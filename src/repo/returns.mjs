// D9：退貨折讓。銷貨退貨回補庫存（原銷貨成本快照優先）、進貨退貨扣減庫存；
// 結算 offset 時在原單建立「退貨沖抵」付款紀錄，超出餘額轉待處理。
// 折讓證明單由會計開立，ERP 只回填 allowance_no / allowance_date 勾稽。
import { AppError } from '../errors.mjs';
import { deleteAttachmentRowsForDoc, removeAttachmentFiles } from './attachments.mjs';
import { nextDocNo, nowIso, tx, writeAudit } from '../db.mjs';
import { costCentsFromMilli, decimalPlaces, divHalfUp, lineAmount, mulDivHalfUp, qtyToMilli, taxOf, unitCostMilliFromTotal } from '../../shared/domain.mjs';
import { getProduct, normalizeComponents, priceUnitForType } from './products.mjs';
import { getParty } from './parties.mjs';
import { assertPeriodUnlocked } from './statements.mjs';
import { rebuildInventory } from './inventory.mjs';
import { pagedQuery } from './pagination.mjs';
import { addPayment, deletePayment } from './payments.mjs';
import { normalizeTaxRate } from './tax-rate.mjs';
import { normalizeInvoiceDate } from './invoice.mjs';
import { anomalyAuditNote, assertNotClosed } from './controls.mjs';

const TYPES = {
  sales_return: { partyKind: 'customer', docTable: 'sales', itemTable: 'sale_items', partyColumn: 'customer_id', paymentType: 'sale', label: '銷貨退貨' },
  purchase_return: { partyKind: 'supplier', docTable: 'purchases', itemTable: 'purchase_items', partyColumn: 'supplier_id', paymentType: 'purchase', label: '進貨退貨' },
};
const SETTLEMENTS = new Set(['offset', 'refund', 'pending']);
const PRICE_UNITS = new Set(['pcs', 'set']);
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function optionalText(value) {
  if (value == null || String(value).trim() === '') return null;
  return String(value).trim();
}

function normalizeDate(value, label = '退貨日期') {
  const m = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
  const probe = m
    ? new Date(Date.UTC(Number(value.slice(0, 4)), Number(value.slice(5, 7)) - 1, Number(value.slice(8, 10))))
    : null;
  if (!m || probe.getUTCFullYear() !== Number(value.slice(0, 4))
    || probe.getUTCMonth() !== Number(value.slice(5, 7)) - 1
    || probe.getUTCDate() !== Number(value.slice(8, 10))) {
    throw new AppError(`${label}「${value}」格式不正確，應為 YYYY-MM-DD。`, 'BAD_REQUEST', { date: value });
  }
  return value;
}

function typeConfig(type) {
  const cfg = TYPES[type];
  if (!cfg) {
    throw new AppError(
      `退貨類型「${type}」不正確，必須是 sales_return（銷貨退貨）或 purchase_return（進貨退貨）。`,
      'BAD_REQUEST',
      { type },
    );
  }
  return cfg;
}

function originalDoc(db, cfg, originalDocId, partyId, date) {
  if (originalDocId == null || originalDocId === '') return null;
  const doc = db.prepare(`select * from ${cfg.docTable} where id = ?`).get(Number(originalDocId));
  if (!doc) {
    throw new AppError(`找不到原單據（id：${originalDocId}）`, 'NOT_FOUND', { original_doc_id: originalDocId });
  }
  if (Number(doc[cfg.partyColumn]) !== Number(partyId)) {
    throw new AppError(
      `原單據 ${doc.doc_no} 的往來對象與退貨單不一致。`,
      'BAD_REQUEST',
      { original_doc_id: doc.id, original_doc_no: doc.doc_no },
    );
  }
  if (date < doc.date) {
    throw new AppError(
      `退貨日期 ${date} 不可早於原單據日期 ${doc.date}（${doc.doc_no}）。`,
      'BAD_REQUEST',
      { date, original_date: doc.date },
    );
  }
  return doc;
}

/** 原單某商品的明細彙總（數量千分位、金額、成本），供超退檢核與成本快照。 */
function originalProductTotals(db, cfg, originalDocId, productId) {
  const rows = db.prepare(
    `select * from ${cfg.itemTable} where ${cfg.docTable === 'sales' ? 'sale_id' : 'purchase_id'} = ? and product_id = ? order by id`,
  ).all(originalDocId, productId);
  if (rows.length === 0) return null;
  return {
    rows,
    qtyMilli: rows.reduce((sum, r) => sum + qtyToMilli(Number(r.qty), '數量'), 0),
    amountTwd: rows.reduce((sum, r) => sum + Number(r.amount_twd ?? 0), 0),
    costTwd: rows.reduce((sum, r) => sum + Number(r.cost_twd ?? costCentsFromMilli(Number(r.qty), Number(r.landed_unit_cost_milli ?? 0))), 0),
  };
}

function normalizeItems(db, cfg, items, original) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new AppError('至少需要一個退貨品項', 'BAD_REQUEST', { items });
  }
  return items.map((raw, index) => {
    const item = raw ?? {};
    const qty = item.qty;
    if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0) {
      throw new AppError(`第 ${index + 1} 列退貨數量必須大於 0`, 'BAD_REQUEST', { index: index + 1, qty });
    }
    if (decimalPlaces(qty) > 3) {
      throw new AppError(`第 ${index + 1} 列退貨數量最多只能有 3 位小數`, 'BAD_REQUEST', { index: index + 1, qty });
    }
    const product = getProduct(db, item.product_id);
    const originalTotals = original ? originalProductTotals(db, cfg, original.id, product.id) : null;
    const originalLine = originalTotals?.rows[0] ?? null;

    // SET-5/SET-8：進貨退貨只能退零件；銷貨退貨可退 set（組）並回補組成零件。
    if (cfg.paymentType === 'purchase' && product.product_type === 'set') {
      throw new AppError(
        `第 ${index + 1} 列商品「${product.name}」是 set 套件，不可進貨退貨；請改退其組成零件`,
        'BAD_REQUEST',
        { index: index + 1, product_id: product.id, product_type: 'set' },
      );
    }
    const expectedUnit = priceUnitForType(product.product_type);
    const priceUnit = item.price_unit ?? originalLine?.price_unit ?? expectedUnit;
    if (!PRICE_UNITS.has(priceUnit)) {
      throw new AppError(
        `第 ${index + 1} 列計價單位「${priceUnit}」不正確，必須是 pcs 或 set；100pcs 已移除`,
        'BAD_REQUEST',
        { index: index + 1, price_unit: priceUnit },
      );
    }
    if (priceUnit !== expectedUnit) {
      throw new AppError(
        `第 ${index + 1} 列商品「${product.name}」計價單位應為 ${expectedUnit}`,
        'BAD_REQUEST',
        { index: index + 1, product_id: product.id, price_unit: priceUnit },
      );
    }
    const unitPrice = item.unit_price_twd ?? originalLine?.unit_price_twd;
    if (typeof unitPrice !== 'number' || !Number.isInteger(unitPrice) || unitPrice < 0) {
      throw new AppError(
        `第 ${index + 1} 列退貨單價必須是大於或等於 0 的整數（分）`,
        'BAD_REQUEST',
        { index: index + 1, unit_price_twd: item.unit_price_twd },
      );
    }

    const qtyMilli = qtyToMilli(qty, '數量');
    let components = [];
    let unitCost;
    let costTwd;
    if (product.product_type === 'set') {
      // 組成快照：明細指定 > 原銷貨單快照（聚合）> 目前主檔組成。
      if (item.components !== undefined) {
        const normalized = normalizeComponents(db, item.components, { setProductId: product.id });
        components = normalized.map((c) => {
          const comp = getProduct(db, c.component_product_id);
          return { ...c, unit_cost_milli: Number(comp.avg_cost_milli ?? 0) };
        });
      } else if (originalTotals) {
        components = originalSetComponents(db, originalTotals);
      } else {
        components = product.components.map((c) => ({
          component_product_id: c.component_product_id,
          qty_per_set: c.qty_per_set,
          unit_cost_milli: Number(c.component_avg_cost_milli ?? 0),
        }));
      }
      if (components.length === 0) {
        throw new AppError(
          `第 ${index + 1} 列 set「${product.name}」未定義組成零件，無法退貨回補`,
          'BAD_REQUEST',
          { index: index + 1, product_id: product.id },
        );
      }
      for (const c of components) {
        const totalTimes1000 = qtyMilli * qtyToMilli(c.qty_per_set, '每組用量');
        if (totalTimes1000 % 1000 !== 0) {
          throw new AppError(
            `第 ${index + 1} 列 set 組成總用量超出千分位精度，請調整組數或每組用量`,
            'BAD_REQUEST',
            { index: index + 1, component_product_id: c.component_product_id },
          );
        }
        // totalMilli 為千分之一單位，成本彙總至分 = totalMilli × unit_cost_milli ÷ 10^6（精確 half-up）
        c.cost_twd = mulDivHalfUp(totalTimes1000 / 1000, c.unit_cost_milli, 1000000);
      }
      costTwd = components.reduce((sum, c) => sum + c.cost_twd, 0);
      unitCost = unitCostMilliFromTotal(costTwd, qty); // 每組成本（毫分/組）
    } else {
      // 成本快照：銷貨退貨連結原單時用原銷貨成本（總成本÷總數量），
      // 其餘（無連結銷貨退貨、進貨退貨）用目前平均成本；進貨退貨重播時會再校正。
      unitCost = Number(product.avg_cost_milli ?? 0);
      if (cfg.paymentType === 'sale' && originalTotals && originalTotals.qtyMilli > 0) {
        unitCost = unitCostMilliFromTotal(originalTotals.costTwd, originalTotals.qtyMilli / 1000);
      }
      costTwd = costCentsFromMilli(qty, unitCost);
    }

    return {
      product_id: product.id,
      product_name: product.name,
      product_type: product.product_type,
      qty,
      qty_milli: qtyMilli,
      price_unit: priceUnit,
      unit_price_twd: unitPrice,
      amount_twd: lineAmount(qty, unitPrice, priceUnit),
      unit_cost_milli: unitCost,
      cost_twd: costTwd,
      components,
      note: optionalText(item.note),
      original_qty_milli: originalTotals?.qtyMilli ?? null,
      // E5：原單價（多列同商品以金額÷數量加權），供異價警示與詳情價差。
      original_unit_price_twd: originalTotals && originalTotals.qtyMilli > 0
        ? divHalfUp(originalTotals.amountTwd, originalTotals.qtyMilli / 1000)
        : null,
    };
  });
}

/**
 * 原銷貨 set 明細的組成快照聚合：每組用量 = 零件總用量 ÷ 原單總組數，
 * 零件成本 = 原快照加權平均。單一明細時即原快照原樣。
 */
function originalSetComponents(db, originalTotals) {
  const byComponent = new Map();
  for (const row of originalTotals.rows) {
    const comps = db.prepare(
      'select * from sale_item_components where sale_item_id = ? order by id',
    ).all(row.id);
    for (const c of comps) {
      const entry = byComponent.get(c.component_product_id) ?? {
        component_product_id: c.component_product_id, totalMilli: 0, weightedMilli: 0n,
      };
      const lineMilli = (qtyToMilli(Number(row.qty), '數量')
        * qtyToMilli(Number(c.qty_per_set), '每組用量')) / 1000;
      entry.totalMilli += lineMilli;
      // 以原快照單位成本（毫分）數量加權聚合，不由已彙總捨入的成本分反推，
      // 單一明細時退貨快照與原銷貨快照毫分完全一致（M4）。
      entry.weightedMilli += BigInt(lineMilli) * BigInt(Number(c.unit_cost_milli ?? 0));
      byComponent.set(c.component_product_id, entry);
    }
  }
  return [...byComponent.values()].map((entry) => {
    const qtyPerSetMilli = (entry.totalMilli * 1000) / originalTotals.qtyMilli;
    if (!Number.isInteger(qtyPerSetMilli)) {
      throw new AppError(
        '原銷貨單 set 組成不一致，無法自動聚合退貨組成，請於退貨明細指定 components',
        'BAD_REQUEST',
        { component_product_id: entry.component_product_id },
      );
    }
    return {
      component_product_id: entry.component_product_id,
      qty_per_set: qtyPerSetMilli / 1000,
      // BigInt 加權平均 half-up 至毫分（weightedMilli = Σ 用量千分位 × 毫分）。
      unit_cost_milli: entry.totalMilli > 0
        ? Number((entry.weightedMilli * 2n + BigInt(entry.totalMilli))
          / (2n * BigInt(entry.totalMilli))) : 0,
    };
  });
}

/** 退貨明細涉及的庫存商品 id。 */
export function returnItemStockProductIds(items) {
  const ids = [];
  for (const item of items) {
    if (item.components?.length) ids.push(...item.components.map((c) => c.component_product_id));
    else ids.push(item.product_id);
  }
  return ids;
}

/** 連結原單時累計退貨數量不得超過原單數量（跨退貨單、同單多列合併）。 */
function assertReturnQtyWithinOriginal(db, type, original, items) {
  if (!original) return;
  const byProduct = new Map();
  for (const item of items) {
    const entry = byProduct.get(item.product_id) ?? { ...item, qty_milli: 0 };
    entry.qty_milli += item.qty_milli;
    byProduct.set(item.product_id, entry);
  }
  for (const item of byProduct.values()) {
    if (item.original_qty_milli == null) {
      throw new AppError(
        `商品「${item.product_name}」不在原單據 ${original.doc_no} 明細中，無法連結退貨。`,
        'BAD_REQUEST',
        { product_id: item.product_id, original_doc_no: original.doc_no },
      );
    }
    const already = db.prepare(`
      select coalesce(sum(ri.qty), 0) as qty
        from returns r join return_items ri on ri.return_id = r.id
       where r.type = ? and r.original_doc_id = ? and ri.product_id = ?
    `).get(type, original.id, item.product_id);
    const alreadyMilli = qtyToMilli(Number(already.qty), '數量');
    const returnableMilli = item.original_qty_milli - alreadyMilli;
    if (item.qty_milli > returnableMilli) {
      throw new AppError(
        `商品「${item.product_name}」退貨數量超過可退數量：原單 ${item.original_qty_milli / 1000} 個、已退 ${alreadyMilli / 1000} 個、可退 ${Math.max(returnableMilli, 0) / 1000} 個。`,
        'BAD_REQUEST',
        {
          product_id: item.product_id,
          original_qty: item.original_qty_milli / 1000,
          already_returned_qty: alreadyMilli / 1000,
          returnable_qty: Math.max(returnableMilli, 0) / 1000,
          requested_qty: item.qty_milli / 1000,
        },
      );
    }
  }
}

/** 進貨退貨不得超過現有庫存（同商品多列合併檢核）。 */
function assertPurchaseReturnStock(db, items) {
  const byProduct = new Map();
  for (const item of items) {
    const entry = byProduct.get(item.product_id) ?? { ...item, qty_milli: 0 };
    entry.qty_milli += item.qty_milli;
    byProduct.set(item.product_id, entry);
  }
  for (const item of byProduct.values()) {
    const product = getProduct(db, item.product_id);
    const stockMilli = qtyToMilli(Number(product.stock_qty), '庫存');
    if (item.qty_milli > stockMilli) {
      throw new AppError(
        `商品「${product.name}」進貨退貨數量 ${item.qty_milli / 1000} 個超過現有庫存 ${stockMilli / 1000} 個。`,
        'BAD_REQUEST',
        { product_id: product.id, product_name: product.name, need: item.qty_milli / 1000, have: stockMilli / 1000 },
      );
    }
  }
}

export function createReturn(db, payload = {}) {
  const data = payload ?? {};
  return tx(db, () => {
    const cfg = typeConfig(data.type);
    const date = normalizeDate(data.date);
    const party = getParty(db, cfg.partyKind, data.party_id);
    assertPeriodUnlocked(db, cfg.partyKind, party.id, date);
    assertNotClosed(db, date, '退貨單');
    const original = originalDoc(db, cfg, data.original_doc_id, party.id, date);

    const settlement = data.settlement ?? (original ? 'offset' : 'pending');
    if (!SETTLEMENTS.has(settlement)) {
      throw new AppError(
        `結算方式「${settlement}」不正確，必須是 offset（沖抵餘額）、refund（退款）或 pending（待處理）。`,
        'BAD_REQUEST',
        { settlement },
      );
    }
    if (settlement === 'offset' && !original) {
      throw new AppError('沖抵餘額必須連結原單據；無原單時請改選退款或待處理。', 'BAD_REQUEST', { settlement });
    }

    const taxRate = normalizeTaxRate(data.tax_rate ?? original?.tax_rate, {
      defaultRate: cfg.paymentType === 'sale' ? 0.05 : 0,
      existingRate: original ? Number(original.tax_rate) : undefined,
    });
    const items = normalizeItems(db, cfg, data.items, original);
    // 進貨退貨先查現有庫存（D9-T3 訊息列現有庫存），再查累計可退數量。
    if (data.type === 'purchase_return') assertPurchaseReturnStock(db, items);
    assertReturnQtyWithinOriginal(db, data.type, original, items);

    const subtotal = items.reduce((sum, item) => sum + item.amount_twd, 0);
    const tax = taxOf(subtotal, taxRate);
    const total = subtotal + tax;
    const cost = items.reduce((sum, item) => sum + item.cost_twd, 0);
    const allowanceNo = optionalText(data.allowance_no);
    const allowanceDate = normalizeInvoiceDate(data.allowance_date, '折讓日期');
    const docNo = nextDocNo(db, data.type, date);
    const at = nowIso();

    const result = db.prepare(`
      insert into returns
        (doc_no, type, party_id, date, original_doc_id, reason, tax_rate,
         subtotal_twd, tax_twd, total_twd, cost_twd, settlement, pending_amount_twd,
         offset_payment_id, allowance_no, allowance_date, note, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, ?, ?, ?, ?)
    `).run(
      docNo, data.type, party.id, date, original?.id ?? null, optionalText(data.reason),
      taxRate, subtotal, tax, total, cost, settlement,
      settlement === 'refund' ? 0 : total,
      allowanceNo, allowanceDate, optionalText(data.note), at, at,
    );
    const id = Number(result.lastInsertRowid);
    const insertItem = db.prepare(`
      insert into return_items
        (return_id, product_id, qty, price_unit, unit_price_twd,
         amount_twd, unit_cost_milli, cost_twd, note)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertComponent = db.prepare(`
      insert into return_item_components
        (return_item_id, component_product_id, qty_per_set, unit_cost_milli, cost_twd)
      values (?, ?, ?, ?, ?)
    `);
    for (const item of items) {
      const result = insertItem.run(id, item.product_id, item.qty, item.price_unit,
        item.unit_price_twd, item.amount_twd, item.unit_cost_milli, item.cost_twd, item.note);
      const returnItemId = Number(result.lastInsertRowid);
      for (const c of item.components ?? []) {
        insertComponent.run(returnItemId, c.component_product_id, c.qty_per_set, c.unit_cost_milli, c.cost_twd);
      }
    }

    rebuildInventory(db, returnItemStockProductIds(items));

    // 結算沖抵：在原單建立付款紀錄，超出未付餘額部分留待處理金額。
    let offsetAmount = 0;
    if (settlement === 'offset' && original && total > 0) {
      const fresh = db.prepare(`select total_twd, paid_amount_twd from ${cfg.docTable} where id = ?`).get(original.id);
      const balance = Number(fresh.total_twd) - Number(fresh.paid_amount_twd ?? 0);
      offsetAmount = Math.min(total, Math.max(balance, 0));
      if (offsetAmount > 0) {
        const payment = addPayment(db, cfg.paymentType, original.id, {
          amount_twd: offsetAmount,
          paid_date: date,
          method: '退貨沖抵',
          note: `退貨沖抵 ${docNo}`,
        });
        db.prepare('update returns set offset_payment_id = ?, pending_amount_twd = ? where id = ?')
          .run(payment.id, total - offsetAmount, id);
      } else {
        db.prepare('update returns set pending_amount_twd = ? where id = ?').run(total, id);
      }
    }

    writeAudit(db, { action: 'create', table: 'returns', recordId: id, after: getReturn(db, id), note: anomalyAuditNote(data) });
    const created = getReturn(db, id);
    // E5：退貨單價與原單價不同時回警示（不阻擋，詳情亦標示價差）。
    const priceWarnings = items
      .filter((item) => item.original_unit_price_twd != null
        && item.unit_price_twd !== item.original_unit_price_twd)
      .map((item) => ({
        product_id: item.product_id,
        product_name: item.product_name,
        original_unit_price_twd: item.original_unit_price_twd,
        unit_price_twd: item.unit_price_twd,
        price_diff_twd: item.unit_price_twd - item.original_unit_price_twd,
      }));
    return {
      id,
      doc_no: docNo,
      total_twd: total,
      offset_amount_twd: offsetAmount,
      pending_amount_twd: Number(created.header.pending_amount_twd),
      price_warnings: priceWarnings,
    };
  });
}

export function getReturn(db, id) {
  const header = db.prepare(`
    select r.*,
           case when r.type = 'sales_return' then c.name else s.name end as party_name,
           case when r.type = 'sales_return' then c.tax_id else s.tax_id end as party_tax_id,
           case when r.type = 'sales_return' then so.doc_no else po.doc_no end as original_doc_no
      from returns r
      left join customers c on r.type = 'sales_return' and c.id = r.party_id
      left join suppliers s on r.type = 'purchase_return' and s.id = r.party_id
      left join sales so on r.type = 'sales_return' and so.id = r.original_doc_id
      left join purchases po on r.type = 'purchase_return' and po.id = r.original_doc_id
     where r.id = ?
  `).get(id);
  if (!header) throw new AppError(`找不到退貨單（id：${id}）`, 'NOT_FOUND', { id });
  const items = db.prepare(`
    select ri.*, p.name as product_name, p.spec as product_spec, p.sku as product_sku,
           p.product_type, p.stock_qty as product_stock_qty
      from return_items ri
      join products p on p.id = ri.product_id
     where ri.return_id = ?
     order by ri.id
  `).all(id).map((item) => ({
    ...item,
    components: db.prepare(`
      select ric.*, cp.name as component_name, cp.spec as component_spec, cp.sku as component_sku,
             cp.stock_qty as component_stock_qty
        from return_item_components ric
        join products cp on cp.id = ric.component_product_id
       where ric.return_item_id = ? order by ric.id
    `).all(item.id),
  }));
  // E5：詳情標示每列原單價與價差（無原單或原單無此商品時為 null）。
  if (header.original_doc_id) {
    const cfg = typeConfig(header.type);
    for (const item of items) {
      const totals = originalProductTotals(db, cfg, header.original_doc_id, item.product_id);
      item.original_unit_price_twd = totals && totals.qtyMilli > 0
        ? divHalfUp(totals.amountTwd, totals.qtyMilli / 1000)
        : null;
      item.price_diff_twd = item.original_unit_price_twd == null
        ? null
        : Number(item.unit_price_twd) - item.original_unit_price_twd;
    }
  } else {
    for (const item of items) {
      item.original_unit_price_twd = null;
      item.price_diff_twd = null;
    }
  }
  return { header, items };
}

export function listReturns(db, { type = '', party_id = null, from = '', to = '', q = '', page, page_size } = {}) {
  const where = [];
  const params = [];
  if (type) {
    typeConfig(type);
    where.push('r.type = ?');
    params.push(type);
  }
  if (party_id != null && party_id !== '') {
    where.push('r.party_id = ?');
    params.push(Number(party_id));
  }
  if (from) { where.push('r.date >= ?'); params.push(from); }
  if (to) { where.push('r.date <= ?'); params.push(to); }
  const keyword = typeof q === 'string' ? q.trim() : '';
  if (keyword) {
    where.push('(r.doc_no like ? or r.allowance_no like ? or r.reason like ? or r.note like ?)');
    const like = `%${keyword}%`;
    params.push(like, like, like, like);
  }
  const whereSql = where.length ? ` where ${where.join(' and ')}` : '';
  const sql = `
    select r.*,
           case when r.type = 'sales_return' then c.name else s.name end as party_name,
           case when r.type = 'sales_return' then so.doc_no else po.doc_no end as original_doc_no,
           (select count(*) from return_items ri where ri.return_id = r.id) as item_count
      from returns r
      left join customers c on r.type = 'sales_return' and c.id = r.party_id
      left join suppliers s on r.type = 'purchase_return' and s.id = r.party_id
      left join sales so on r.type = 'sales_return' and so.id = r.original_doc_id
      left join purchases po on r.type = 'purchase_return' and po.id = r.original_doc_id
      ${whereSql}
     order by r.date desc, r.id desc`;
  return pagedQuery(db, {
    countSql: `select count(*) as c from returns r${whereSql}`,
    sql, params, page, pageSize: page_size,
  });
}

/** 回填折讓單號／日期與備註（會計開立後勾稽）；不改金額與結算。 */
export function updateReturn(db, id, payload = {}) {
  const data = payload ?? {};
  return tx(db, () => {
    const before = getReturn(db, id);
    assertNotClosed(db, before.header.date, '退貨單');
    const sets = [];
    const params = [];
    if (Object.hasOwn(data, 'allowance_no')) {
      sets.push('allowance_no = ?');
      params.push(optionalText(data.allowance_no));
    }
    if (Object.hasOwn(data, 'allowance_date')) {
      sets.push('allowance_date = ?');
      params.push(normalizeInvoiceDate(data.allowance_date, '折讓日期'));
    }
    if (Object.hasOwn(data, 'reason')) {
      sets.push('reason = ?');
      params.push(optionalText(data.reason));
    }
    if (Object.hasOwn(data, 'note')) {
      sets.push('note = ?');
      params.push(optionalText(data.note));
    }
    if (sets.length === 0) return before;
    sets.push('updated_at = ?');
    params.push(nowIso(), id);
    db.prepare(`update returns set ${sets.join(', ')} where id = ?`).run(...params);
    const after = getReturn(db, id);
    writeAudit(db, { action: 'update', table: 'returns', recordId: id, before, after });
    return after;
  });
}

export function deleteReturn(db, id) {
  let removedAttachmentFiles = [];
  const result = tx(db, () => {
    const before = getReturn(db, id);
    const { header } = before;
    assertNotClosed(db, header.date, '退貨單');
    if (header.allowance_no) {
      throw new AppError(
        `退貨單 ${header.doc_no} 已回填折讓單號 ${header.allowance_no}，不可直接刪除；請先清空折讓單號並於備註註明原因。`,
        'CONFLICT',
        { id, allowance_no: header.allowance_no },
      );
    }
    const cfg = typeConfig(header.type);
    assertPeriodUnlocked(db, cfg.partyKind, header.party_id, header.date);

    if (header.offset_payment_id) {
      const payment = db.prepare('select id from payments where id = ?').get(header.offset_payment_id);
      if (payment) deletePayment(db, payment.id);
    }
    writeAudit(db, { action: 'delete', table: 'returns', recordId: id, before, after: null });
    const productIds = returnItemStockProductIds(before.items);
    removedAttachmentFiles = deleteAttachmentRowsForDoc(db, 'return', id);
    db.prepare('delete from returns where id = ?').run(id);
    rebuildInventory(db, productIds);
  });
  removeAttachmentFiles(removedAttachmentFiles);
  return result;
}

/** 原單刪除／改往來對象前的守衛：已有連結退貨單時擋下。 */
export function assertNoLinkedReturns(db, type, originalDocId, actionLabel = '刪除') {
  const row = db.prepare(
    'select doc_no from returns where type = ? and original_doc_id = ? order by id limit 1',
  ).get(type, originalDocId);
  if (row) {
    throw new AppError(
      `此單據已有連結退貨單 ${row.doc_no}，不可${actionLabel}；請先由管理者刪除退貨單。`,
      'CONFLICT',
      { return_doc_no: row.doc_no },
    );
  }
}

/** 編輯原單明細後，累計退貨數量不得超過新明細數量。 */
export function assertReturnsWithinItems(db, type, originalDocId, items) {
  const returned = db.prepare(`
    select ri.product_id, coalesce(sum(ri.qty), 0) as qty, p.name as product_name
      from returns r
      join return_items ri on ri.return_id = r.id
      join products p on p.id = ri.product_id
     where r.type = ? and r.original_doc_id = ?
     group by ri.product_id
  `).all(type, originalDocId);
  if (returned.length === 0) return;
  const newQty = new Map();
  for (const item of items) {
    newQty.set(item.product_id, (newQty.get(item.product_id) ?? 0) + qtyToMilli(Number(item.qty), '數量'));
  }
  for (const row of returned) {
    const returnedMilli = qtyToMilli(Number(row.qty), '數量');
    if (returnedMilli > (newQty.get(row.product_id) ?? 0)) {
      throw new AppError(
        `商品「${row.product_name}」已退貨 ${returnedMilli / 1000} 個，修改後原單數量不足，請先處理退貨單。`,
        'CONFLICT',
        { product_id: row.product_id, returned_qty: returnedMilli / 1000 },
      );
    }
  }
}
