import { AppError } from '../errors.mjs';
import { qtyToMilli } from '../../shared/domain.mjs';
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
  const productRows = ids.map((id) => db.prepare(
    'select id, name, spec, material from products where id = ?',
  ).get(id));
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
             item_id, component_id, qty, doc_qty, qty_per_set, unit_cost, existing_cost
        from (
          select 'purchase' as kind, 0 as kind_order, p.id as doc_id,
                 p.doc_no, p.date, p.created_at, pi.id as item_id, null as component_id,
                 pi.qty, null as doc_qty, null as qty_per_set,
                 pi.landed_unit_cost_milli as unit_cost, null as existing_cost
            from purchases p
            join purchase_items pi on pi.purchase_id = p.id
           where pi.product_id = ?
          union all
          select 'sale' as kind, 2 as kind_order, s.id as doc_id,
                 s.doc_no, s.date, s.created_at, si.id as item_id, null as component_id,
                 si.qty, null, null, null as unit_cost, si.cost_twd as existing_cost
            from sales s
            join sale_items si on si.sale_id = s.id
           where si.product_id = ?
             and not exists (select 1 from sale_item_components sic where sic.sale_item_id = si.id)
          union all
          select 'sale' as kind, 2 as kind_order, s.id as doc_id,
                 s.doc_no, s.date, s.created_at, si.id as item_id, sic.id as component_id,
                 null, si.qty, sic.qty_per_set, null as unit_cost, sic.cost_twd as existing_cost
            from sales s
            join sale_items si on si.sale_id = s.id
            join sale_item_components sic on sic.sale_item_id = si.id
           where sic.component_product_id = ?
          union all
          select 'adjustment' as kind, 1 as kind_order, a.id as doc_id,
                 a.doc_no, a.date, a.created_at, a.id as item_id, null as component_id,
                 a.qty_delta as qty, null, null, a.unit_cost_milli as unit_cost, null as existing_cost
            from inventory_adjustments a
           where a.product_id = ?
          union all
          select r.type as kind, 3 as kind_order, r.id as doc_id,
                 r.doc_no, r.date, r.created_at, ri.id as item_id, null as component_id,
                 ri.qty, null, null, ri.unit_cost_milli as unit_cost, ri.cost_twd as existing_cost
            from returns r
            join return_items ri on ri.return_id = r.id
           where ri.product_id = ?
             and not exists (select 1 from return_item_components ric where ric.return_item_id = ri.id)
          union all
          select r.type as kind, 3 as kind_order, r.id as doc_id,
                 r.doc_no, r.date, r.created_at, ri.id as item_id, ric.id as component_id,
                 null, ri.qty, ric.qty_per_set, ric.unit_cost_milli as unit_cost, ric.cost_twd as existing_cost
            from returns r
            join return_items ri on ri.return_id = r.id
            join return_item_components ric on ric.return_item_id = ri.id
           where ric.component_product_id = ?
        )
       order by date, created_at, kind_order, doc_id, item_id, component_id
    `).all(product.id, product.id, product.id, product.id, product.id, product.id);

    // 庫存與平均成本全部以整數運算：stockMilli = 千分之一單位，avgCost = 毫分/個（M4）。
    let stockMilli = 0n;
    let avgCost = 0n;
    const checkedSales = new Set();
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

      if (movement.kind === 'purchase' || movement.kind === 'sales_return'
        || (movement.kind === 'adjustment' && qtyMilli > 0n)) {
        if (movement.kind === 'sales_return' && movement.component_id != null) {
          affectedReturnItems.add(movement.item_id);
          affectedReturns.add(movement.doc_id);
        }
        const nextMilli = stockMilli + qtyMilli;
        const unitCost = BigInt(Number(movement.unit_cost));
        // 加權平均：roundHalfUp((stock × avg + qty × unitCost) ÷ next)
        avgCost = halfUpDivide(stockMilli * avgCost + qtyMilli * unitCost, nextMilli);
        stockMilli = nextMilli;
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
        stockMilli += qtyMilli;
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
        // 成本彙總至分：qtyMilli × avgMilli ÷ 10^6，half-up。
        const itemCost = halfUpDivide(qtyMilli * avgCost, 1000000n);
        if (Number(itemCost) !== Number(movement.existing_cost ?? 0)
          || Number(avgCost) !== Number(movement.unit_cost ?? 0)) {
          const ret = db.prepare('select party_id, date from returns where id = ?').get(movement.doc_id);
          assertPeriodUnlocked(db, 'supplier', ret.party_id, ret.date);
          db.prepare('update return_items set unit_cost_milli = ?, cost_twd = ? where id = ?')
            .run(Number(avgCost), Number(itemCost), movement.item_id);
        }
        affectedReturns.add(movement.doc_id);
        stockMilli -= qtyMilli;
        continue;
      }

      if (!checkedSales.has(movement.doc_id)) {
        checkedSales.add(movement.doc_id);
        const saleRows = db.prepare(`
          select si.qty as qty, null as qty_per_set from sale_items si
           where si.sale_id = ? and si.product_id = ?
             and not exists (select 1 from sale_item_components sic where sic.sale_item_id = si.id)
          union all
          select si.qty, sic.qty_per_set from sale_items si
            join sale_item_components sic on sic.sale_item_id = si.id
           where si.sale_id = ? and sic.component_product_id = ?
        `).all(movement.doc_id, product.id, movement.doc_id, product.id);
        const saleMilli = saleRows.reduce((sum, row) => {
          if (row.qty_per_set == null) return sum + BigInt(qtyToMilli(Number(row.qty), '數量'));
          return sum + (BigInt(qtyToMilli(Number(row.qty), '數量'))
            * BigInt(qtyToMilli(Number(row.qty_per_set), '每組用量'))) / 1000n;
        }, 0n);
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

      // 銷貨成本彙總至分：roundHalfUp(qtyMilli × avgMilli ÷ 10^6)；set 逐零件快照。
      const itemCost = halfUpDivide(qtyMilli * avgCost, 1000000n);
      if (Number(itemCost) !== Number(movement.existing_cost ?? 0)
        || (movement.component_id != null
          && Number(db.prepare('select unit_cost_milli from sale_item_components where id = ?').get(movement.component_id)?.unit_cost_milli ?? -1) !== Number(avgCost))) {
        const sale = db.prepare('select customer_id, date from sales where id = ?').get(movement.doc_id);
        assertPeriodUnlocked(db, 'customer', sale.customer_id, sale.date);
        if (movement.component_id != null) {
          db.prepare('update sale_item_components set unit_cost_milli = ?, cost_twd = ? where id = ?')
            .run(Number(avgCost), Number(itemCost), movement.component_id);
        } else {
          updateSaleItem.run(Number(itemCost), movement.item_id);
        }
      }
      if (movement.component_id != null) affectedSaleItems.add(movement.item_id);
      affectedSales.add(movement.doc_id);
      stockMilli -= qtyMilli;
    }

    updateProduct.run(milliToQty(stockMilli), Number(avgCost), at, product.id);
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
