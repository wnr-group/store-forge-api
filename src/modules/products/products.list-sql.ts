import { sql, type SQL } from 'drizzle-orm';
import { categories, products } from '../../database/schema/index.js';

/**
 * SQL pieces shared by every product list (the product list and the products of a category), so "in stock", "low stock"
 * and the columns of a list row mean the same thing everywhere.
 *
 * NOTE: correlated subqueries use explicit "products"."id": Drizzle omits the table qualifier in single-table
 * selects, and a bare "id" would silently bind to the INNER table.
 */

/** Stock the merchant can actually sell: variant total for products with variants, else the product quantity. */
export const effectiveStock = sql<number>`case when "products"."has_variants"
  then coalesce((select sum(v.quantity) from "product_variants" v where v.product_id = "products"."id" and v.is_active), 0)
  else "products"."quantity" end`;

export type StockStatus = 'all' | 'in' | 'low' | 'out' | 'untracked';

/** The WHERE condition of a stock filter; undefined for `all`. */
export function stockCondition(stock: StockStatus): SQL | undefined {
  switch (stock) {
    case 'untracked':
      return sql`${products.trackInventory} = false`;
    case 'out':
      return sql`${products.trackInventory} and ${effectiveStock} <= 0`;
    case 'low':
      return sql`${products.trackInventory} and ${effectiveStock} > 0 and ${effectiveStock} <= ${products.lowStockThreshold}`;
    case 'in':
      return sql`${products.trackInventory} and ${effectiveStock} > ${products.lowStockThreshold}`;
    default:
      return undefined;
  }
}

/**
 * The columns of one row of a product list. The query must be `from products left join categories on
 * categories.id = products.category_id` (the category name is the product's main category).
 */
export const productListColumns = {
  id: products.id,
  name: products.name,
  slug: products.slug,
  sku: products.sku,
  status: products.status,
  priceMinor: products.priceMinor,
  hasVariants: products.hasVariants,
  variantCount: sql<number>`(select count(*)::int from "product_variants" v where v.product_id = "products"."id")`,
  trackInventory: products.trackInventory,
  stock: sql<number>`${effectiveStock}::int`,
  lowStockThreshold: products.lowStockThreshold,
  categoryName: categories.name,
  imagePath: sql<
    string | null
  >`(select i.storage_path from "product_images" i where i.product_id = "products"."id" order by i.is_primary desc, i.position asc limit 1)`,
  updatedAt: products.updatedAt,
  createdAt: products.createdAt,
};
