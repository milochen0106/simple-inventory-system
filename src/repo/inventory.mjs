import { AppError } from '../errors.mjs';
import { roundHalfUp } from '../../shared/domain.mjs';
import { assertPeriodUnlocked } from './statements.mjs';

const QTY_EPSILON = 1e-9;

/** Rebuild current stock and sale cost snapshots in effective transaction order. */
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
        )
       order by date, created_at, kind_order, doc_id, item_id
    `).all(product.id, product.id, product.id);

    let stockQty = 0;
    let avgCost = 0;
    const checkedSales = new Set();
    for (const movement of movements) {
      const qty = Number(movement.qty);
      if (movement.kind === 'purchase' || (movement.kind === 'adjustment' && qty > 0)) {
        const nextQty = stockQty + qty;
        avgCost = roundHalfUp((stockQty * avgCost + qty * Number(movement.unit_cost)) / nextQty);
        stockQty = nextQty;
        continue;
      }

      if (movement.kind === 'adjustment') {
        const removedQty = Math.abs(qty);
        if (stockQty <= QTY_EPSILON || removedQty > stockQty + QTY_EPSILON) {
          throw new AppError(
            `庫存不足，無法依日期順序重算：${product.name} 的調整單 ${movement.doc_no} 要減少 ${removedQty} 個，當時庫存 ${stockQty} 個。`,
            'CONFLICT',
            [{ product_id: product.id, need: removedQty, have: stockQty, adjustment_id: movement.doc_id }],
          );
        }
        stockQty += qty;
        if (stockQty <= QTY_EPSILON) stockQty = 0;
        continue;
      }

      if (!checkedSales.has(movement.doc_id)) {
        checkedSales.add(movement.doc_id);
        const saleQty = Number(db.prepare(
          'select coalesce(sum(qty), 0) as qty from sale_items where sale_id = ? and product_id = ?',
        ).get(movement.doc_id, product.id).qty);
        if (stockQty <= QTY_EPSILON || saleQty > stockQty + QTY_EPSILON) {
          const details = [{
            product_id: product.id,
            product_name: product.name,
            need: saleQty,
            have: stockQty,
          }];
          const extras = [product.spec, product.material].filter((value) => value != null && value !== '');
          const label = extras.length ? `${product.name}（${extras.join('，')}）` : product.name;
          throw new AppError(
            `庫存不足，無法依日期順序重算：「${label}」需要 ${saleQty} 個，現有 ${stockQty} 個（銷貨單 ${movement.doc_no}，${movement.date}）。`,
            'CONFLICT',
            details,
          );
        }
      }

      const itemCost = roundHalfUp(qty * avgCost);
      if (itemCost !== Number(movement.existing_cost)) {
        const sale = db.prepare('select customer_id, date from sales where id = ?').get(movement.doc_id);
        assertPeriodUnlocked(db, 'customer', sale.customer_id, sale.date);
        updateSaleItem.run(itemCost, movement.item_id);
      }
      affectedSales.add(movement.doc_id);
      stockQty -= qty;
      if (stockQty <= QTY_EPSILON) stockQty = 0;
    }

    updateProduct.run(stockQty, avgCost, at, product.id);
  }

  const updateSale = db.prepare(`
    update sales
       set cost_twd = (select coalesce(sum(cost_twd), 0) from sale_items where sale_id = ?)
     where id = ?
  `);
  for (const saleId of affectedSales) updateSale.run(saleId, saleId);
}
