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
    'update products set stock_qty = ?, avg_cost_twd = ?, updated_at = ? where id = ?',
  );
  const updateSaleItem = db.prepare('update sale_items set cost_twd = ? where id = ?');
  const affectedSales = new Set();
  const affectedReturns = new Set();
  const at = new Date().toISOString();

  for (const product of productRows) {
    if (!product) continue;
    const movements = db.prepare(`
      select kind, kind_order, doc_id, doc_no, date, created_at,
             item_id, qty, unit_cost, existing_cost
        from (
          select 'purchase' as kind, 0 as kind_order, p.id as doc_id,
                 p.doc_no, p.date, p.created_at, pi.id as item_id,
                 pi.qty, pi.landed_unit_cost_twd as unit_cost, null as existing_cost
            from purchases p
            join purchase_items pi on pi.purchase_id = p.id
           where pi.product_id = ?
          union all
          select 'sale' as kind, 2 as kind_order, s.id as doc_id,
                 s.doc_no, s.date, s.created_at, si.id as item_id,
                 si.qty, null as unit_cost, si.cost_twd as existing_cost
            from sales s
            join sale_items si on si.sale_id = s.id
           where si.product_id = ?
          union all
          select 'adjustment' as kind, 1 as kind_order, a.id as doc_id,
                 a.doc_no, a.date, a.created_at, a.id as item_id,
                 a.qty_delta as qty, a.unit_cost_twd as unit_cost, null as existing_cost
            from inventory_adjustments a
           where a.product_id = ?
          union all
          select r.type as kind, 3 as kind_order, r.id as doc_id,
                 r.doc_no, r.date, r.created_at, ri.id as item_id,
                 ri.qty, ri.unit_cost_twd as unit_cost, ri.cost_twd as existing_cost
            from returns r
            join return_items ri on ri.return_id = r.id
           where ri.product_id = ?
        )
       order by date, created_at, kind_order, doc_id, item_id
    `).all(product.id, product.id, product.id, product.id);

    // 庫存與平均成本全部以整數運算：stockMilli = 千分之一單位，avgCost = 分/個。
    let stockMilli = 0n;
    let avgCost = 0n;
    const checkedSales = new Set();
    for (const movement of movements) {
      const qtyMilli = BigInt(qtyToMilli(Number(movement.qty), '數量'));

      if (movement.kind === 'purchase' || movement.kind === 'sales_return'
        || (movement.kind === 'adjustment' && qtyMilli > 0n)) {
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
        const itemCost = halfUpDivide(qtyMilli * avgCost, 1000n);
        if (Number(itemCost) !== Number(movement.existing_cost ?? 0)
          || Number(avgCost) !== Number(movement.unit_cost ?? 0)) {
          const ret = db.prepare('select party_id, date from returns where id = ?').get(movement.doc_id);
          assertPeriodUnlocked(db, 'supplier', ret.party_id, ret.date);
          db.prepare('update return_items set unit_cost_twd = ?, cost_twd = ? where id = ?')
            .run(Number(avgCost), Number(itemCost), movement.item_id);
        }
        affectedReturns.add(movement.doc_id);
        stockMilli -= qtyMilli;
        continue;
      }

      if (!checkedSales.has(movement.doc_id)) {
        checkedSales.add(movement.doc_id);
        const saleRows = db.prepare(
          'select qty from sale_items where sale_id = ? and product_id = ?',
        ).all(movement.doc_id, product.id);
        const saleMilli = saleRows.reduce(
          (sum, row) => sum + BigInt(qtyToMilli(Number(row.qty), '數量')),
          0n,
        );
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

      // 銷貨成本：roundHalfUp(qtyMilli × avgCost ÷ 1000)
      const itemCost = halfUpDivide(qtyMilli * avgCost, 1000n);
      if (Number(itemCost) !== Number(movement.existing_cost ?? 0)) {
        const sale = db.prepare('select customer_id, date from sales where id = ?').get(movement.doc_id);
        assertPeriodUnlocked(db, 'customer', sale.customer_id, sale.date);
        updateSaleItem.run(Number(itemCost), movement.item_id);
      }
      affectedSales.add(movement.doc_id);
      stockMilli -= qtyMilli;
    }

    updateProduct.run(milliToQty(stockMilli), Number(avgCost), at, product.id);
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
