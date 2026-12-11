import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright';
import { drizzle } from 'drizzle-orm/d1';
import { expect, it, vi } from 'vitest';
import app from '../../src/app';
import { catalogReader } from '../../src/shopping/catalog';
import { catalogServer, readCatalogTool } from '../../src/shopping/catalog-mcp';
import { BudgetLedger } from '../../src/shopping/budget';
import { PRICE } from '../../src/shopping/pricing';
import { SessionHandler } from '../../src/shopping/session';
import { mockEnv } from '../mocks/env';
import { scriptedDatabase } from '../mocks/scriptedDatabase';
import { bindingPlan, completion } from '../shopping/fixtures';
import { MemoryBudgetStorage, MemorySessionStorage } from '../shopping/storage';
import { createHttpsProxy } from './httpsProxy';

// Run against the companion storefront's production build. A loopback TLS proxy
// serves those assets and the real API routes under their normal browser origins.
const dist = resolve(process.env.LULU_DIST ?? '../luluspeedworks/dist');
const shop = 'https://luluspeedworks.com';
const api = 'https://api.luluspeedworks.com';
const part = {
  id: 101,
  name: 'Pit tray',
  description: 'Organize small parts.',
  price: 12.5,
  sku: 'TRAY',
  skuNumber: 'TRAY',
  filamentType: 'PLA',
  image: '',
  categories: [],
};
const blue = {
  publicId: crypto.randomUUID(),
  color: 'Blue',
  name: 'Ocean',
  hexValue: '#0000ff',
  profile: 'PLA',
  available: true,
  provider: 'Slant 3D',
};
const colors = [
  blue,
  {
    ...blue,
    publicId: crypto.randomUUID(),
    name: 'Ruby',
    color: 'Red',
    hexValue: '#ff0000',
  },
];
const types: Record<string, string> = {
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.html': 'text/html',
};

it.each([
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
])('selects blue in the guest MCP App at $width px without inference or a bag write', async viewport => {
  const env = mockEnv();
  const database = scriptedDatabase([], [part], part);
  vi.mocked(drizzle).mockReturnValue(database.db);
  const provider = vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({
      success: true,
      data: [
        ...colors,
        {
          ...blue,
          publicId: crypto.randomUUID(),
          color: 'Green',
          available: false,
        },
      ],
    }),
  );
  env.COLOR_CACHE = { get: async () => null } as unknown as KVNamespace;
  const budget = new BudgetLedger(new MemoryBudgetStorage());
  const infer = vi.fn(async request => {
    const tool = request.messages.find(
      (message: { role: string }) => message.role === 'tool',
    );
    if (!tool) {
      expect(request.messages.at(-1).content).toBe('Find the Pit tray');
      return {
        ...completion(),
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              tool_calls: [
                {
                  id: 'find',
                  type: 'function',
                  function: {
                    name: 'catalog_search',
                    arguments: JSON.stringify({ query: 'Pit tray' }),
                  },
                },
              ],
            },
          },
        ],
      };
    }
    expect(JSON.parse(tool.content)).toMatchObject([
      { id: part.id, name: part.name },
    ]);
    const plan = bindingPlan(part.id);
    // The host also supports a valid single-entry rail without a focused card.
    const components =
      viewport.width === 390
        ? plan.components
            .filter(node => node.component !== 'DetailImage')
            .map(node =>
              node.component === 'ProductFocus'
                ? { ...node, product: null, images: [] }
                : node,
            )
        : plan.components;
    return completion(JSON.stringify({ ...plan, components }));
  });
  const handler = new SessionHandler(new MemorySessionStorage(), {
    enabled: () => true,
    priceVersion: PRICE.version,
    ledger: () => ({
      admit: async (...args) => budget.admit(...args),
      reserve: async (...args) => budget.reserve(...args),
      settle: async (...args) => budget.settle(...args),
    }),
    read: query =>
      readCatalogTool(catalogServer(catalogReader(env.DB), vi.fn()), query),
    infer,
    waitUntil: () => {},
  });
  env.SHOPPING_AGENT = {
    idFromName: (id: string) => id,
    get: () => ({ fetch: (request: Request) => handler.onRequest(request) }),
  } as unknown as typeof env.SHOPPING_AGENT;
  env.AGENT_NETWORK_SECRET = 'local-catalog-browser-test-network-key';
  const calls: string[] = [];
  const methods: string[] = [];
  const proxy = await createHttpsProxy([shop, api], async request => {
    const url = new URL(request.url);
    if (url.origin === shop) {
      const file = resolve(
        dist,
        '.' + (url.pathname === '/' ? '/index.html' : url.pathname),
      );
      if (!file.startsWith(dist + sep))
        return new Response(null, { status: 404 });
      return new Response(await readFile(file).catch(() => null), {
        headers: {
          'content-type': types[extname(file)] ?? 'application/octet-stream',
        },
      });
    }
    calls.push(url.pathname);
    if (url.pathname === '/mcp' && request.method === 'POST')
      methods.push((await request.clone().json()).method);
    if (url.pathname === '/mcp' || url.pathname.startsWith('/agent/')) {
      request.headers.set('cf-connecting-ip', '127.0.0.1');
      return app.fetch(request, env);
    }
    const fixtures: Record<string, unknown> = {
      '/api/auth/get-session': null,
      '/categories': [],
      '/products': {
        products: [],
        pagination: {
          page: 1,
          limit: 100,
          totalItems: 0,
          totalPages: 1,
          hasNextPage: false,
          hasPreviousPage: false,
        },
      },
      '/product/101': part,
      '/v2/colors': { success: true, data: colors },
    };
    return Response.json(fixtures[url.pathname] ?? null, {
      status: url.pathname in fixtures ? 200 : 404,
      headers: {
        'access-control-allow-origin': shop,
        'access-control-allow-credentials': 'true',
      },
    });
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport,
      isMobile: viewport.width < 500,
      hasTouch: viewport.width < 500,
      proxy: { server: proxy.url },
      ignoreHTTPSErrors: true,
    });
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => console.error(error.message));
    page.on('console', message => {
      if (message.type() === 'error') console.error(message.text());
    });
    await page.goto(shop);
    const send = page.getByRole('button', { name: 'Send shopping request' });
    await page
      .getByRole('textbox', { name: 'YOUR SHOPPING REQUEST' })
      .fill('Find the Pit tray');
    await send.click();
    await page.getByRole('link', { name: 'Pit tray', exact: true }).waitFor();
    const picker = page
      .frameLocator('iframe[title="Available colors for Pit tray"]')
      .frameLocator('iframe[title="Color picker"]')
      .getByLabel('Available colors');
    await picker
      .locator('option', { hasText: 'Blue' })
      .waitFor({ state: 'attached' })
      .catch(async error => {
        throw new Error(
          `Color lookup failed: ${await page.locator('main').innerText()} · ${JSON.stringify(methods)}`,
          { cause: error },
        );
      });
    expect(await picker.locator('option').allTextContents()).toEqual([
      'Choose a color',
      'Blue',
      'Red',
    ]);
    expect(
      await page.getByRole('button', { name: 'Bag (0)' }).isVisible(),
    ).toBe(true);
    expect(infer).toHaveBeenCalledTimes(2);
    await picker.selectOption({ label: 'Blue' });
    expect(await picker.inputValue()).toBe(blue.publicId);
    await page.getByRole('link', { name: 'Pit tray', exact: true }).click();
    const selected = page.getByLabel('Color', { exact: true });
    await expect.poll(() => selected.inputValue()).toBe(blue.publicId);
    expect(
      await page.getByRole('button', { name: 'Bag (0)' }).isVisible(),
    ).toBe(true);
    expect(infer).toHaveBeenCalledTimes(2);
    expect(methods).toEqual(
      expect.arrayContaining([
        'initialize',
        'tools/list',
        'tools/call',
        'resources/read',
      ]),
    );
    expect(calls.some(path => path.startsWith('/cart/'))).toBe(false);
    expect(provider).toHaveBeenCalled();
    expect(proxy.failures).toEqual([]);
  } finally {
    await browser.close();
    await proxy.close();
  }
});
