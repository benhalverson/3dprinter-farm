import { eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { BASE_URL_V2 } from '../constants';
import { type addCartItemSchema, productsTable } from '../db/schema';
import type { WorkerEnv } from '../factory';

const filamentSchema = z.object({
  publicId: z.string().uuid(),
  profile: z.string(),
  hexValue: z.string().trim().min(1),
  name: z.string().trim().min(1).optional(),
  color: z.string().trim().min(1),
  provider: z.string(),
  available: z.boolean(),
});
const scope = z.object({
  profile: z.unknown(),
  provider: z.unknown(),
  available: z.unknown(),
});

export async function availableFilaments(
  env: Pick<WorkerEnv['Bindings'], 'COLOR_CACHE' | 'SLANT_API_V2'>,
  material: string,
  fresh = false,
) {
  try {
    const cached = fresh
      ? null
      : await env.COLOR_CACHE.get(`v3:colors:${material}:true:all`);
    let raw: unknown;
    if (cached) raw = JSON.parse(cached);
    else {
      const response = await fetch(`${BASE_URL_V2}filaments`, {
        headers: { Authorization: `Bearer ${env.SLANT_API_V2}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error('Filament service unavailable');
      raw = await response.json();
    }
    const { data } = z
      .object({ success: z.literal(true), data: z.array(z.unknown()) })
      .parse(raw);
    const byId = new Map<string, z.infer<typeof filamentSchema>>();
    for (const row of data) {
      const { profile, available, provider } = scope.parse(row);
      if (
        (typeof profile === 'string' && profile !== material) ||
        available === false ||
        (typeof provider === 'string' && provider.toLowerCase() !== 'slant 3d')
      )
        continue;
      const filament = filamentSchema.parse(row);
      const prior = byId.get(filament.publicId);
      if (prior && JSON.stringify(prior) !== JSON.stringify(filament))
        throw new Error('Conflicting filament ID');
      byId.set(filament.publicId, filament);
    }
    if (byId.size > 512) throw new Error('Too many filament options');
    return [...byId.values()];
  } catch {
    throw new HTTPException(503, {
      message: 'Cannot verify filament availability; try again',
    });
  }
}

/** Checks the persisted SKU material and current provider availability before a cart write. */
export async function validateCartConfiguration(
  db: WorkerEnv['Variables']['db'],
  env: Pick<WorkerEnv['Bindings'], 'COLOR_CACHE' | 'SLANT_API_V2'>,
  input: z.infer<typeof addCartItemSchema>,
  availability: 'provider' | 'browse' = 'provider',
) {
  const [product] = await db
    .select({ filamentType: productsTable.filamentType })
    .from(productsTable)
    .where(eq(productsTable.skuNumber, input.skuNumber))
    .all();
  if (!product || product.filamentType !== input.filamentType)
    throw new HTTPException(400, { message: 'Product or material is invalid' });
  const filaments = await availableFilaments(
    env,
    input.filamentType,
    availability === 'provider',
  );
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
