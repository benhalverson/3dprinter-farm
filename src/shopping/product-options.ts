import { eq } from 'drizzle-orm';
import { productsTable } from '../db/schema';
import type { WorkerEnv } from '../factory';
import { availableFilaments } from '../modules/cartConfiguration';

export async function productOptions(
  db: WorkerEnv['Variables']['db'],
  env: WorkerEnv['Bindings'],
  id: number,
) {
  const product = await db
    .select({
      id: productsTable.id,
      name: productsTable.name,
      skuNumber: productsTable.skuNumber,
      filamentType: productsTable.filamentType,
    })
    .from(productsTable)
    .where(eq(productsTable.id, id))
    .get();
  if (!product?.skuNumber || !product.filamentType) return undefined;
  const colors = await availableFilaments(env, product.filamentType);
  return {
    product,
    colors,
    view: {
      productId: product.id,
      name: product.name,
      material: product.filamentType,
      colors: colors.map(color => ({
        filamentId: color.publicId,
        color: color.color,
        name: color.name ?? color.color,
        hex: color.hexValue,
      })),
    },
  };
}
