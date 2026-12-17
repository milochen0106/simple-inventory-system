import { AppError } from '../errors.mjs';
import { apportion, qtyToMilli } from '../../shared/domain.mjs';
import { assertPeriodUnlocked } from './statements.mjs';

/** BigInt 有理數 half-up（.5 遠離零）；denominator 必須為正。 */
function halfUpDivide(numerator, denominator) {
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const quotient = abs / denominator;
  const remainder = abs % denominator;
  const rounded = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

/** 千分之一整數 → 一般數量（僅用於顯示與寫回 REAL 欄位）。 */
function milliToQty(milli) {
  return Number(milli) / 1000;
}

/**
 * Rebuild current stock and sale cost snapshots in effective transaction order.
 *
 * 數量一律換成「千分之一」整數（qtyMilli）累加與比較，避免浮點誤差；
 * 加權平均與銷貨成本用 BigInt 有理數一次 half-up。
 */
export function rebuildInventory(db, productIds) {
  const ids = [...new Set(productIds)];
  // 中-10：商品列一次載入（原逐 id 查詢）。
  const productById = new Map();
  if (ids.length) {
    for (const row of db.prepare(
      `select id, name, spec, material from products
        where id in (${ids.map(() => '?').join(', ')})`,
    ).all(...ids)) productById.set(Number(row.id), row);
  }
  const productRows = ids.map((id) => productById.get(Number(id)));
  const updateProduct = db.prepare(
    'update products set stock_qty = ?, avg_cost_milli = ?, updated_at = ? where id = ?',
  );
  const updateSaleItem = db.prepare('update sale_items set cost_twd = ? where id = ?');
  const affectedSales = new Set();
  const affectedReturns = new Set();
  const affectedSaleItems = new Set();
  const affectedReturnItems = new Set();
  const at = new Date().toISOString();

  for (const product of productRows) {
    if (!product) continue;
    // Sprint 7：set 銷貨／銷貨退貨以組成快照逐零件移動庫存；
    // 直接明細（part）與組成明細互斥（有組成快照者不重複計直接列）。
    const movements = db.prepare(`
      select kind, kind_order, doc_id, doc_no, date, created_at,
             item_id, component_id, qty, doc_qty, qty_per_set, unit_cost, existing_cost,
             original_doc_id, item_amount, customs_duty_twd, freight_twd,
             tax_in_cost, tax_twd, party_id, component_unit_cost
        from (
          select 'purchase' as kind, 0 as kind_order, p.id as doc_id,
                 p.doc_no, p.date, p.created_at, pi.id as item_id, null as component_id,
                 pi.qty, null as doc_qty, null as qty_per_set,
                 pi.landed_unit_cost_milli as unit_cost, null as existing_cost, null as original_doc_id,
                 pi.amount_twd as item_amount, p.customs_duty_twd, p.freight_twd,
                 p.tax_in_cost, p.tax_twd, null as party_id, null as component_unit_cost
            from purchases p
            join purchase_items pi on pi.purchase_id = p.id
           where pi.product_id = ?
          union all
          select 'sale' as kind, 2 as kind_order, s.id as doc_id,
                 s.doc_no, s.date, s.created_at, si.id as item_id, null as component_id,
                 si.qty, null, null, null as unit_cost, si.cost_twd as existing_cost, null as original_doc_id,
                 null, null, null, null, null, s.customer_id as party_id, null as component_unit_cost
            from sales s
            join sale_items si on si.sale_id = s.id
           where si.product_id = ?
             and not exists (select 1 from sale_item_components sic where sic.sale_item_id = si.id)
          union all
          select 'sale' as kind, 2 as kind_order, s.id as doc_id,
                 s.doc_no, s.date, s.created_at, si.id as item_id, sic.id as component_id,
                 null, si.qty, sic.qty_per_set, null as unit_cost, sic.cost_twd as existing_cost, null as original_doc_id,
                 null, null, null, null, null, s.customer_id as party_id, sic.unit_cost_milli as component_unit_cost
            from sales s
            join sale_items si on si.sale_id = s.id
            join sale_item_components sic on sic.sale_item_id = si.id
           where sic.component_product_id = ?
          union all
          select 'adjustment' as kind, 1 as kind_order, a.id as doc_id,
                 a.doc_no, a.date, a.created_at, a.id as item_id, null as component_id,
                 a.qty_delta as qty, null, null, a.unit_cost_milli as unit_cost, null as existing_cost, null as original_doc_id,
                 null, null, null, null, null, null as party_id, null as component_unit_cost
            from inventory_adjustments a
           where a.product_id = ?
          union all
          select r.type as kind, 3 as kind_order, r.id as doc_id,
                 r.doc_no, r.date, r.created_at, ri.id as item_id, null as component_id,
                 ri.qty, null, null, ri.unit_cost_milli as unit_cost, ri.cost_twd as existing_cost, r.original_doc_id,
                 null, null, null, null, null, r.party_id as party_id, null as component_unit_cost
            from returns r
            join return_items ri on ri.return_id = r.id
           where ri.product_id = ?
             and not exists (select 1 from return_item_components ric where ric.return_item_id = ri.id)
          union all
          select r.type as kind, 3 as kind_order, r.id as doc_id,
                 r.doc_no, r.date, r.created_at, ri.id as item_id, ric.id as component_id,
                 null, ri.qty, ric.qty_per_set, ric.unit_cost_milli as unit_cost, ric.cost_twd as existing_cost, r.original_doc_id,
                 null, null, null, null, null, r.party_id as party_id, ric.unit_cost_milli as component_unit_cost
            from returns r
            join return_items ri on ri.return_id = r.id
            join return_item_components ric on ric.return_item_id = ri.id
           where ric.component_product_id = ?
        )
       order by date, created_at, kind_order, doc_id, item_id, component_id
    `).all(product.id, product.id, product.id, product.id, product.id, product.id);

    // 連結原單的銷退必須在原銷貨之後重播（同日補登原單 created_at 較晚、
    // 或原單日期事後被改晚時，排序可能把退貨排到原單之前）：把該退貨
    // movement 移到原銷貨 movements 之後，成本才能取原單重播後快照。
    for (let i = 0; i < movements.length; i += 1) {
      const m = movements[i];
      if (m.kind !== 'sales_return' || m.original_doc_id == null) continue;
      let lastSale = -1;
      for (let j = i + 1; j < movements.length; j += 1) {
        if (movements[j].kind === 'sale'
          && Number(movements[j].doc_id) === Number(m.original_doc_id)) lastSale = j;
      }
      if (lastSale > i) {
        movements.splice(lastSale, 0, movements.splice(i, 1)[0]);
        i -= 1;
      }
    }

    // stockMilli = 千分之一單位；stockValue = 庫存總成本值
    // （qtyMilli × 毫分，即分 × 10^6），平均成本僅顯示/快照時 half-up。
    // L-4：不每筆入庫捨入平均再回乘，消除漂移；進貨以分攤後總成本精確入帳。
    let stockMilli = 0n;
    let stockValue = 0n;
    let lastAvgMilli = 0n;
    const avgMilliNow = () => (stockMilli > 0n
      ? halfUpDivide(stockValue, stockMilli) : lastAvgMilli);
    const purchaseLineTotals = new Map();
    const purchaseLineTotalCents = (movement) => {
      let byItem = purchaseLineTotals.get(movement.doc_id);
      if (!byItem) {
        const items = db.prepare(
          'select id, amount_twd from purchase_items where purchase_id = ? order by id',
        ).all(movement.doc_id);
        const overhead = Number(movement.customs_duty_twd ?? 0)
          + Number(movement.freight_twd ?? 0)
          + (Number(movement.tax_in_cost ?? 0) ? Number(movement.tax_twd ?? 0) : 0);
        const shares = apportion(
          items.map((item) => ({ amountTwd: Number(item.amount_twd) })), overhead,
        );
        byItem = new Map(items.map((item, i) => [
          item.id, Number(item.amount_twd) + shares[i],
        ]));
        purchaseLineTotals.set(movement.doc_id, byItem);
      }
      return byItem.get(movement.item_id) ?? Number(movement.item_amount ?? 0);
    };
    const checkedSales = new Set();
    // 各銷貨單出庫當下總值/庫存（平均成本精確分數），供連結銷退精確回補。
    const saleUnitCostByDoc = new Map();
    // 中-10：qtyMilli 與各銷貨單總需求一次預算（原逐 sale 額外查詢
    // sale_items/components 重算需求；movements 本身即完整需求清單）。
    const saleMilliByDoc = new Map();
    for (const movement of movements) {
      let qtyMilli;
      if (movement.component_id != null) {
        const totalMilliTimes1000 = BigInt(qtyToMilli(Number(movement.doc_qty), '數量'))
          * BigInt(qtyToMilli(Number(movement.qty_per_set), '每組用量'));
        if (totalMilliTimes1000 % 1000n !== 0n) {
          throw new AppError(
            `set 組成總用量超出千分位精度（單據 ${movement.doc_no}）：組數 × 每組用量須可精確表示到 0.001 個。`,
            'BAD_REQUEST',
            { doc_no: movement.doc_no },
          );
        }
        qtyMilli = totalMilliTimes1000 / 1000n;
      } else {
        qtyMilli = BigInt(qtyToMilli(Number(movement.qty), '數量'));
      }
      movement.qty_milli_big = qtyMilli;
      if (movement.kind === 'sale') {
        const key = Number(movement.doc_id);
        saleMilliByDoc.set(key, (saleMilliByDoc.get(key) ?? 0n) + qtyMilli);
      }
    }

    for (const movement of movements) {
      const qtyMilli = movement.qty_milli_big;

      if (movement.kind === 'purchase' || movement.kind === 'sales_return'
        || (movement.kind === 'adjustment' && qtyMilli > 0n)) {
        let unitCost = BigInt(Number(movement.unit_cost));
        let valueDelta = qtyMilli * unitCost;
        if (movement.kind === 'purchase') {
          valueDelta = BigInt(purchaseLineTotalCents(movement)) * 1000000n;
        }
        if (movement.kind === 'sales_return') {
          if (movement.component_id != null) affectedReturnItems.add(movement.item_id);
          affectedReturns.add(movement.doc_id);
          if (movement.original_doc_id != null) {
            // 連結原單的銷退：入庫成本取原銷貨「重播當下」成本快照，
            // 早期進貨更正後銷貨與銷退成本同步校正並回寫快照（part 與
            // set 組成皆然，比照 purchase_return 分支含期間鎖定檢查）。
            // 無連結退貨維持建立當下快照語意（無原單可對齊，不隨重播改寫）。
            const replayed = saleUnitCostByDoc.get(Number(movement.original_doc_id));
            if (replayed != null) {
              unitCost = halfUpDivide(replayed.value, replayed.stock);
              valueDelta = halfUpDivide(qtyMilli * replayed.value, replayed.stock);
            } else if (movement.component_id != null) {
              // 原單不在本次重播 movements 內（例：組成與原單不一致）：
              // 退回讀原單組成快照加權平均。
              const rows = db.prepare(`
                select sic.unit_cost_milli, si.qty, sic.qty_per_set
                  from sale_item_components sic
                  join sale_items si on si.id = sic.sale_item_id
                 where si.sale_id = ? and sic.component_product_id = ?`).all(
                movement.original_doc_id, product.id);
              let weighted = 0n; let totalMilli = 0n;
              for (const row of rows) {
                const lineMilli = (BigInt(qtyToMilli(Number(row.qty), '數量'))
                  * BigInt(qtyToMilli(Number(row.qty_per_set), '每組用量'))) / 1000n;
                weighted += lineMilli * BigInt(Number(row.unit_cost_milli ?? 0));
                totalMilli += lineMilli;
              }
              if (totalMilli > 0n) unitCost = halfUpDivide(weighted, totalMilli);
            } else {
              const row = db.prepare(`
                select coalesce(sum(cost_twd), 0) as cost,
                       coalesce(sum(cast(round(qty * 1000) as integer)), 0) as qty_milli
                  from sale_items
                 where sale_id = ? and product_id = ?
                   and not exists (select 1 from sale_item_components sic
                                    where sic.sale_item_id = sale_items.id)`).get(
                movement.original_doc_id, product.id);
              if (Number(row.qty_milli) > 0) {
                unitCost = halfUpDivide(
                  BigInt(Number(row.cost)) * 1000000n, BigInt(Number(row.qty_milli)));
              }
            }
            if (replayed == null) valueDelta = qtyMilli * unitCost;
            const itemCost = halfUpDivide(valueDelta, 1000000n);
            if (Number(itemCost) !== Number(movement.existing_cost ?? 0)
              || Number(unitCost) !== Number(movement.unit_cost ?? 0)) {
              assertPeriodUnlocked(db, 'customer', movement.party_id, movement.date);
              if (movement.component_id != null) {
                db.prepare(
                  'update return_item_components set unit_cost_milli = ?, cost_twd = ? where id = ?',
                ).run(Number(unitCost), Number(itemCost), movement.component_id);
              } else {
                db.prepare(
                  'update return_items set unit_cost_milli = ?, cost_twd = ? where id = ?',
                ).run(Number(unitCost), Number(itemCost), movement.item_id);
              }
            }
          }
        }
        stockValue += valueDelta;
        stockMilli += qtyMilli;
        if (stockMilli > 0n) lastAvgMilli = avgMilliNow();
        continue;
      }

      if (movement.kind === 'adjustment') {
        const removedMilli = -qtyMilli;
        if (stockMilli <= 0n || removedMilli > stockMilli) {
          throw new AppError(
            `庫存不足，無法依日期順序重算：${product.name} 的調整單 ${movement.doc_no} 要減少 ${milliToQty(removedMilli)} 個，當時庫存 ${milliToQty(stockMilli)} 個。`,
            'CONFLICT',
            [{
              product_id: product.id,
              need: milliToQty(removedMilli),
              have: milliToQty(stockMilli),
              adjustment_id: movement.doc_id,
            }],
          );
        }
        stockValue += halfUpDivide(qtyMilli * stockValue, stockMilli);
        stockMilli += qtyMilli;
        if (stockMilli > 0n) lastAvgMilli = avgMilliNow();
        continue;
      }

      if (movement.kind === 'purchase_return') {
        // 進貨退貨：以當時平均成本扣減（avg 不變），成本快照隨重播更新。
        if (stockMilli <= 0n || qtyMilli > stockMilli) {
          throw new AppError(
            `庫存不足，無法依日期順序重算：「${product.name}」進貨退貨單 ${movement.doc_no} 要退回 ${milliToQty(qtyMilli)} 個，當時庫存 ${milliToQty(stockMilli)} 個。`,
            'CONFLICT',
            [{ product_id: product.id, product_name: product.name, need: milliToQty(qtyMilli), have: milliToQty(stockMilli), return_id: movement.doc_id }],
          );
        }
        const avgMilli = avgMilliNow();
        const itemCost = halfUpDivide(qtyMilli * stockValue, stockMilli * 1000000n);
        if (Number(itemCost) !== Number(movement.existing_cost ?? 0)
          || Number(avgMilli) !== Number(movement.unit_cost ?? 0)) {
          assertPeriodUnlocked(db, 'supplier', movement.party_id, movement.date);
          db.prepare('update return_items set unit_cost_milli = ?, cost_twd = ? where id = ?')
            .run(Number(avgMilli), Number(itemCost), movement.item_id);
        }
        affectedReturns.add(movement.doc_id);
        stockValue -= halfUpDivide(qtyMilli * stockValue, stockMilli);
        stockMilli -= qtyMilli;
        if (stockMilli > 0n) lastAvgMilli = avgMilliNow();
        continue;
      }

      if (!checkedSales.has(movement.doc_id)) {
        checkedSales.add(movement.doc_id);
        const saleMilli = saleMilliByDoc.get(Number(movement.doc_id)) ?? 0n;
        if (stockMilli <= 0n || saleMilli > stockMilli) {
          const details = [{
            product_id: product.id,
            product_name: product.name,
            need: milliToQty(saleMilli),
            have: milliToQty(stockMilli),
          }];
          const extras = [product.spec, product.material].filter((value) => value != null && value !== '');
          const label = extras.length ? `${product.name}（${extras.join('，')}）` : product.name;
          throw new AppError(
            `庫存不足，無法依日期順序重算：「${label}」需要 ${milliToQty(saleMilli)} 個，現有 ${milliToQty(stockMilli)} 個（銷貨單 ${movement.doc_no}，${movement.date}）。`,
            'CONFLICT',
            details,
          );
        }
      }

      const avgMilli = avgMilliNow();
      const itemCost = halfUpDivide(qtyMilli * stockValue, stockMilli * 1000000n);
      if (Number(itemCost) !== Number(movement.existing_cost ?? 0)
        || (movement.component_id != null
          && Number(movement.component_unit_cost ?? -1) !== Number(avgMilli))) {
        assertPeriodUnlocked(db, 'customer', movement.party_id, movement.date);
        if (movement.component_id != null) {
          db.prepare('update sale_item_components set unit_cost_milli = ?, cost_twd = ? where id = ?')
            .run(Number(avgMilli), Number(itemCost), movement.component_id);
        } else {
          updateSaleItem.run(Number(itemCost), movement.item_id);
        }
      }
      if (!saleUnitCostByDoc.has(Number(movement.doc_id))) {
        saleUnitCostByDoc.set(Number(movement.doc_id),
          { value: stockValue, stock: stockMilli });
      }
      if (movement.component_id != null) affectedSaleItems.add(movement.item_id);
      affectedSales.add(movement.doc_id);
      stockValue -= halfUpDivide(qtyMilli * stockValue, stockMilli);
      stockMilli -= qtyMilli;
      if (stockMilli > 0n) lastAvgMilli = avgMilliNow();
    }

    updateProduct.run(milliToQty(stockMilli), Number(avgMilliNow()), at, product.id);
  }

  for (const saleItemId of affectedSaleItems) {
    db.prepare(
      `update sale_items set cost_twd = (select coalesce(sum(cost_twd), 0)
         from sale_item_components where sale_item_id = ?) where id = ?`,
    ).run(saleItemId, saleItemId);
  }
  for (const returnItemId of affectedReturnItems) {
    db.prepare(
      `update return_items set cost_twd = (select coalesce(sum(cost_twd), 0)
         from return_item_components where return_item_id = ?) where id = ?`,
    ).run(returnItemId, returnItemId);
    // 每組成本快照（毫分/組）隨組成成本同步：cost_twd × 10^6 ÷ qty_milli。
    const item = db.prepare('select qty, cost_twd from return_items where id = ?')
      .get(returnItemId);
    if (item) {
      const qtyMilli = BigInt(qtyToMilli(Number(item.qty), '數量'));
      if (qtyMilli > 0n) {
        db.prepare('update return_items set unit_cost_milli = ? where id = ?').run(
          Number(halfUpDivide(BigInt(Number(item.cost_twd)) * 1000000n, qtyMilli)),
          returnItemId,
        );
      }
    }
  }
  const updateSale = db.prepare(`
    update sales
       set cost_twd = (select coalesce(sum(cost_twd), 0) from sale_items where sale_id = ?)
     where id = ?
  `);
  for (const saleId of affectedSales) updateSale.run(saleId, saleId);
  const updateReturn = db.prepare(`
    update returns
       set cost_twd = (select coalesce(sum(cost_twd), 0) from return_items where return_id = ?)
     where id = ?
  `);
  for (const returnId of affectedReturns) updateReturn.run(returnId, returnId);
}
