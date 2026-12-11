import { drizzle } from 'drizzle-orm/d1';
import { beforeEach, expect, it, vi } from 'vitest';
import app from '../../src/app';
import { catalogAppMime, catalogAppUri } from '../../src/shopping/catalog-app';
import { catalogServer, readCatalogTool } from '../../src/shopping/catalog-mcp';
import { scriptedDatabase } from '../mocks/scriptedDatabase';
import { mockEnv } from '../mocks/env';
import { catalog } from './fixtures';

const env = mockEnv();
const product = {
  id: 1,
  name: 'Pit tray',
  skuNumber: 'TRAY',
  filamentType: 'PLA',
};
const blue = {
  publicId: crypto.randomUUID(),
  color: 'Blue',
  hexValue: '#0000ff',
  profile: 'PLA',
  available: true,
  provider: 'Slant 3D',
};
const red = {
  ...blue,
  publicId: crypto.randomUUID(),
  color: 'Red',
  hexValue: '#ff0000',
};
const get = vi.fn();
beforeEach(() => {
  get.mockReset().mockResolvedValue(null);
  env.COLOR_CACHE = { get } as unknown as KVNamespace;
});
async function rpc(method: string, params: object = {}) {
  const response = await app.request(
    '/mcp',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    },
    env,
  );
  expect(response.status).toBe(200);
  return (await response.json()).result;
}
const call = (name: string, args: object) =>
  rpc('tools/call', { name, arguments: args });
it('negotiates stateless MCP and advertises an interactive resource on the read-only color tool', async () => {
  const init = await rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  expect(init.protocolVersion).toBe('2025-11-25');
  const { tools } = await rpc('tools/list');
  expect(tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
    'catalog_detail',
    'catalog_list',
    'catalog_search',
    'selection_options',
  ]);
  expect(
    tools.every(
      (tool: { annotations: { readOnlyHint: boolean } }) =>
        tool.annotations.readOnlyHint,
    ),
  ).toBe(true);
  expect(
    tools.find((tool: { name: string }) => tool.name === 'selection_options')
      ._meta.ui.resourceUri,
  ).toBe(catalogAppUri);
  expect((await rpc('resources/list')).resources[0].uri).toBe(catalogAppUri);
  expect(
    (await rpc('resources/read', { uri: catalogAppUri })).contents[0],
  ).toMatchObject({
    uri: catalogAppUri,
    mimeType: catalogAppMime,
    text: expect.stringContaining('ui/initialize'),
  });
});
it('filters unavailable, other-material and other-provider filaments before returning guest choices', async () => {
  const data = scriptedDatabase(
    [catalog[0]],
    [catalog[0]],
    product,
    undefined,
    [],
  );
  vi.mocked(drizzle).mockReturnValue(data.db);
  get.mockResolvedValue(
    JSON.stringify({
      success: true,
      data: [
        blue,
        red,
        { ...blue, available: false },
        { ...red, profile: 'ABS' },
        { ...blue, provider: 'other' },
      ],
    }),
  );
  expect(
    (await call('catalog_search', { query: 'tray' })).structuredContent.items,
  ).toEqual([catalog[0]]);
  expect(
    (await call('catalog_detail', { id: 1 })).structuredContent.items,
  ).toEqual([catalog[0]]);
  expect(
    (
      await call('selection_options', { productId: 1 })
    ).structuredContent.colors.map((option: { color: string }) => option.color),
  ).toEqual(['Blue', 'Red']);
  expect((await call('selection_options', { productId: 3 })).isError).toBe(
    true,
  );
  expect(
    (await call('catalog_detail', { id: 3 })).structuredContent.items,
  ).toEqual([]);
  expect(
    data.calls.every(
      call =>
        !['insert', 'update', 'delete', 'run', 'batch'].includes(call.method),
    ),
  ).toBe(true);
});
it.each([
  { rows: [blue, blue, { profile: 'ABS' }], ok: true },
  { rows: [blue, { ...blue, name: 'conflicting variant' }], ok: false },
  { rows: [blue, { ...red, color: '  ' }], ok: false },
])('normalizes only unambiguous in-scope filament rows', async ({
  rows,
  ok,
}) => {
  vi.mocked(drizzle).mockReturnValue(scriptedDatabase(product).db);
  get.mockResolvedValue(JSON.stringify({ success: true, data: rows }));
  const result = await call('selection_options', { productId: 1 });
  if (ok)
    expect(result.structuredContent.colors).toEqual([
      {
        filamentId: blue.publicId,
        color: 'Blue',
        name: 'Blue',
        hex: blue.hexValue,
      },
    ]);
  else expect(result.isError).toBe(true);
});
it('rejects invalid tool input and reports provider failure without returning colors', async () => {
  const data = scriptedDatabase(product);
  vi.mocked(drizzle).mockReturnValue(data.db);
  expect((await call('selection_options', { productId: -1 })).isError).toBe(
    true,
  );
  expect(
    (
      await call('selection_options', {
        productId: 1,
        filamentId: blue.publicId,
      })
    ).isError,
  ).toBe(true);
  expect(data.calls).toHaveLength(0);
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ success: true, data: [blue] }, { status: 503 }),
  );
  expect(await call('selection_options', { productId: 1 })).toMatchObject({
    isError: true,
    content: [{ text: 'Color availability unavailable' }],
  });
});
it('delivers model catalog reads through the registered MCP tool', async () => {
  const read = vi.fn().mockResolvedValue(catalog);
  const query = {
    name: 'catalog_search' as const,
    arguments: { query: 'tray' },
  };
  expect(await readCatalogTool(catalogServer(read, vi.fn()), query)).toEqual(
    catalog,
  );
  expect(read).toHaveBeenCalledWith(query);
});
