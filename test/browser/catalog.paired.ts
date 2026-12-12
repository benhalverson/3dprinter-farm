import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { chromium } from 'playwright';
import { drizzle } from 'drizzle-orm/d1';
import { expect, it, vi } from 'vitest';
import app from '../../src/app';
import { catalogAppHtml } from '../../src/shopping/catalog-app';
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
    name: 'Navy',
    color: 'Blue',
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

it('clears a failed resource result on first load and after success, then restores choices', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<iframe sandbox="allow-scripts"></iframe>');
    await page.locator('iframe').evaluate((frame, html) => {
      frame.srcdoc = html;
    }, catalogAppHtml);
    const resource = page.frameLocator('iframe');
    const select = resource.getByRole('combobox');
    await select.waitFor();
    expect(
      await resource.locator('body').evaluate(body => getComputedStyle(body).backgroundColor),
    ).toBe('rgb(23, 30, 23)');
    expect(
      await select.evaluate(control => control.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(44);
    async function deliver(params: object) {
      await page
        .locator('iframe')
        .evaluate(
          (frame, params) =>
            frame.contentWindow!.postMessage(
              {
                jsonrpc: '2.0',
                method: 'ui/notifications/tool-result',
                params,
              },
              '*',
            ),
          params,
        );
    }
    const success = {
      structuredContent: {
        productId: 101,
        material: 'PLA',
        colors: [{ filamentId: blue.publicId, color: 'Blue', name: 'Ocean' }],
      },
    };
    for (const failure of [{ isError: true, content: [] }, { content: [] }]) {
      await deliver(failure);
      await expect.poll(() => select.isDisabled()).toBe(true);
      expect(await select.locator('option').count()).toBe(1);
      expect(await resource.getByRole('status').textContent()).toContain(
        'could not be loaded',
      );
      await deliver(success);
      await expect.poll(() => select.isEnabled()).toBe(true);
      await select.selectOption(blue.publicId);
    }
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
});

it.each([
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
  { width: 1440, height: 1000, populated: true },
  { width: 390, height: 844, populated: true },
])('selects blue in the storefront A2UI picker at $width px without inference or a bag write', async viewport => {
  const env = mockEnv();
  const database = scriptedDatabase(
    ...(viewport.populated ? [[{ revision: 4, userId: null }]] : []),
    [],
    [part],
    part,
  );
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
  const saved = {
    cartId: crypto.randomUUID(),
    guestToken: crypto.randomUUID(),
    revision: crypto.randomUUID(),
    pending: false,
    ownerId: null,
  };
  const bagPath = '/cart/' + saved.cartId;
  const line = {
    id: 12,
    productId: 'TRAY',
    filamentId: blue.publicId,
    color: 'Blue',
    quantity: 2,
    filamentType: 'PLA',
    name: 'Saved tray',
    price: 12.5,
  };
  const bagLabel = viewport.populated ? 'Bag (2)' : 'Bag (0)';
  const calls: string[] = [];
  const cartWrites: string[] = [];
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
    if (
      viewport.populated &&
      url.pathname.endsWith('/runs') &&
      request.method === 'POST'
    ) {
      expect((await request.clone().json()).cart).toEqual({
        id: saved.cartId,
        revision: 4,
      });
      expect(request.headers.get('X-Cart-Token')).toBe(saved.guestToken);
    }
    if (url.pathname === '/mcp' && request.method === 'POST')
      methods.push((await request.clone().json()).method);
    if (url.pathname === '/mcp' || url.pathname.startsWith('/agent/')) {
      request.headers.set('cf-connecting-ip', '127.0.0.1');
      return app.fetch(request, env);
    }
    if (
      url.pathname.startsWith('/cart/') &&
      !['GET', 'OPTIONS'].includes(request.method)
    )
      cartWrites.push(url.pathname);
    const fixtures: Record<string, unknown> = {
      [bagPath]: { items: [line], total: 25 },
      [bagPath + '/agent-state']: {
        cartId: saved.cartId,
        revision: 4,
        items: [
          {
            id: 12,
            productId: 101,
            filamentId: blue.publicId,
            color: 'Blue',
            quantity: 2,
            material: 'PLA',
            name: 'Saved tray',
            unitPrice: 12.5,
          },
        ],
      },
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
        'access-control-allow-headers': 'X-Cart-Token,Content-Type',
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
    const key = 'lulu-cart-v2:' + api;
    if (viewport.populated)
      await page.addInitScript(
        ({ key, saved }) => localStorage.setItem(key, JSON.stringify(saved)),
        { key, saved },
      );
    await page.goto(shop);
    const send = page.getByRole('button', { name: 'Send shopping request' });
    await page
      .getByRole('textbox', { name: 'YOUR SHOPPING REQUEST' })
      .fill('Find the Pit tray');
    await send.click();
    await page
      .getByRole('link', { name: 'Pit tray', exact: true })
      .waitFor()
      .catch(async e => {
        throw Error(
          (await page.locator('main').innerText()) +
            ' ' +
            JSON.stringify(calls),
          { cause: e },
        );
      });
    const picker = page.getByRole('combobox', { name: 'Available colors', exact: true });
    await picker
      .locator('option', { hasText: 'Ocean' })
      .waitFor({ state: 'attached' })
      .catch(async error => {
        throw new Error(
          `Color lookup failed: ${await page.locator('main').innerText()} · ${JSON.stringify(methods)}`,
          { cause: error },
        );
      });
    expect(await page.locator('iframe').count()).toBe(0);
    expect(await picker.locator('option').allTextContents()).toEqual([
      'Choose a color',
      'Blue — Ocean',
      'Blue — Navy',
    ]);
    const dimensions = await picker.evaluate(async control => {
      await document.fonts.ready;
      const rect = control.getBoundingClientRect();
      return {
        fits: rect.left >= 0 && rect.right <= innerWidth,
        widthFraction: rect.width / control.parentElement!.getBoundingClientRect().width,
        hasStorefrontFont: Array.from(document.fonts).some(
          font => font.family === 'Barlow' && font.status === 'loaded',
        ),
        background: getComputedStyle(control).backgroundColor,
      };
    });
    expect(dimensions.fits).toBe(true);
    expect(dimensions.widthFraction).toBeGreaterThan(0.9);
    expect(dimensions.hasStorefrontFont).toBe(true);
    expect(dimensions.background).toBe('rgb(30, 39, 28)');
    expect(await page.getByRole('button', { name: bagLabel }).isVisible()).toBe(
      true,
    );
    expect(infer).toHaveBeenCalledTimes(2);
    await picker.focus();
    await picker.press('End');
    expect(await picker.evaluate(control => getComputedStyle(control).outlineWidth)).toBe('2px');
    await expect.poll(() => picker.inputValue()).toBe(colors[1].publicId);
    await picker.press('ArrowUp');
    expect(await picker.inputValue()).toBe(blue.publicId);
    await page.getByRole('link', { name: 'Pit tray', exact: true }).click();
    const selected = page.getByLabel('Color', { exact: true });
    await expect.poll(() => selected.inputValue()).toBe(blue.publicId);
    expect(await page.getByRole('button', { name: bagLabel }).isVisible()).toBe(
      true,
    );
    expect(infer).toHaveBeenCalledTimes(2);
    expect(methods).toEqual(
      expect.arrayContaining([
        'initialize',
        'tools/list',
        'tools/call',
      ]),
    );
    expect(methods).not.toContain('resources/read');
    expect(cartWrites).toEqual([]);
    if (viewport.populated) {
      expect(calls).toContain(bagPath + '/agent-state');
      expect(
        await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), key),
      ).toEqual(saved);
      await page.getByRole('button', { name: bagLabel }).click();
      expect(
        await page
          .getByRole('button', { name: 'Increase Saved tray quantity' })
          .isVisible(),
      ).toBe(true);
    } else expect(calls.some(path => path.startsWith('/cart/'))).toBe(false);
    expect(provider).toHaveBeenCalled();
    expect(proxy.failures).toEqual([]);
  } finally {
    await browser.close();
    await proxy.close();
  }
});
