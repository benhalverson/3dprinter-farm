import { eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { BASE_URL_V2 } from '../constants';
import { type addCartItemSchema, productsTable } from '../db/schema';
import type { WorkerEnv } from '../factory';

const filamentsSchema = z.object({
  success: z.literal(true),
  data: z.array(
    z.object({
      publicId: z.string().uuid(),
      profile: z.string(),
      hexValue: z.string(),
      color: z.string(),
      provider: z.string(),
      available: z.boolean(),
    }),
  ),
});

/** Read the catalog of filament offered for a fixed material without modifying the cache. */
export async function availableFilaments(
  env: Pick<WorkerEnv['Bindings'], 'COLOR_CACHE' | 'SLANT_API_V2'>,
  material: string,
) {
  let filaments: z.infer<typeof filamentsSchema>;
  try {
    const cached = await env.COLOR_CACHE.get(`v2:colors:${material}:true:all`);
    if (cached) {
      filaments = filamentsSchema.parse(JSON.parse(cached));
    } else {
      const response = await fetch(`${BASE_URL_V2}filaments`, {
        headers: { Authorization: `Bearer ${env.SLANT_API_V2}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error('Filament service unavailable');
      filaments = filamentsSchema.parse(await response.json());
    }
  } catch {
    throw new HTTPException(503, {
      message: 'Cannot verify filament availability; try again',
    });
  }
  return filaments.data.filter(
    item =>
      item.available &&
      item.profile === material &&
      item.provider.toLowerCase() === 'slant 3d',
  );
}

/** Checks the persisted SKU material and current provider availability before a cart write. */
export async function validateCartConfiguration(
  db: WorkerEnv['Variables']['db'],
  env: Pick<WorkerEnv['Bindings'], 'COLOR_CACHE' | 'SLANT_API_V2'>,
  input: z.infer<typeof addCartItemSchema>,
) {
  const [product] = await db
    .select({ filamentType: productsTable.filamentType })
    .from(productsTable)
    .where(eq(productsTable.skuNumber, input.skuNumber))
    .all();
  if (!product || product.filamentType !== input.filamentType)
    throw new HTTPException(400, { message: 'Product or material is invalid' });
  const filaments = await availableFilaments(env, input.filamentType);
  const filament = filaments.find(item => item.publicId === input.filamentId);
  if (
    !filament ||
    ![filament.hexValue.toLowerCase(), filament.color.toLowerCase()].includes(
      input.color.toLowerCase(),
    )
  ) {
    throw new HTTPException(400, {
      message: 'Choose an available color for this material',
    });
  }
}
