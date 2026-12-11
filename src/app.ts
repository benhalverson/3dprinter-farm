import { Scalar } from '@scalar/hono-api-reference';
import { generateSpecs } from 'hono-openapi';
import { completeReference, referenceDocumentation } from './docs/reference';
import factory from './factory';
import {
  browserCors,
  catalogCors,
  browserOriginGuard,
  privateResponseCache,
} from './utils/browserSecurity';
import checkoutQuotes from './routes/checkoutQuotes';
import catalogPhotos from './routes/catalogPhotos';
import adminOrders from './routes/adminOrders';
import auth from './routes/auth';
import authApi from './routes/authApi';
import ordersRouter from './routes/orders';
import notifications from './routes/notifications';
import paymentsRouter from './routes/payments';
import printer from './routes/printer';
import product from './routes/product';
import productDrafts from './routes/productDrafts';
import productV2 from './routes/productV2';
import shoppingAgent from './routes/shoppingAgent';
import catalogMcp from './routes/catalogMcp';
import shoppingCart from './routes/shoppingCart';
import inPersonSales from './routes/inPersonSales';
import squareCatalog from './routes/squareCatalog';
import userRouter from './routes/users';
import { requestLogger } from './utils/requestLogger';
import { validateBindings, featureReadiness } from './utils/validateBindings';

const app = factory
  .createApp()
  /** Preserves route-specific JSON failures without hiding mounted OpenAPI metadata. */
  .onError((error, c) => {
    if (c.req.path.startsWith('/notifications/')) {
      console.error('notification.request_failed');
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'Notification request failed' }, 500);
    }
    if (c.req.path === '/cart/shipping') {
      c.header('Cache-Control', 'no-store');
      return c.json({ error: 'Failed to retrieve shipping estimate' }, 500);
    }
    // Draft middleware owns the structured log and JSON response. Keep the
    // handler on the parent so mounted OpenAPI metadata remains discoverable.
    if (/^\/admin\/product-drafts(?:\/|$)/.test(c.req.path))
      return c.json({ error: 'Product draft request failed' }, 500);
    if ('getResponse' in error && typeof error.getResponse === 'function') {
      const response = error.getResponse();
      return c.newResponse(response.body, response);
    }
    console.error(error);
    return c.text('Internal Server Error', 500);
  })
  .use(requestLogger)
  .use(privateResponseCache)
  .use(browserOriginGuard)
  .use('/mcp', catalogCors)
  .use(browserCors)
  .get('/live', c => c.json({ status: 'ok' }))
  .get('/ready', c => {
    try {
      validateBindings(c.env as Record<string, unknown>);
      return c.json({ status: 'ok', features: featureReadiness(c.env as Record<string, unknown>) });
    } catch {
      return c.json({ status: 'error', features: featureReadiness(c.env as Record<string, unknown>) }, 503);
    }
  })
  .get('/health', c => {
    try {
      validateBindings(c.env as Record<string, unknown>);
      return c.json({ status: 'ok' });
    } catch (e) {
      return c.json({ status: 'error', message: (e as Error).message }, 503);
    }
  })
  .route('/api/auth', authApi)
  .route('/auth', auth)
  .route('/agent', shoppingAgent)
  .route('/mcp', catalogMcp)
  .route('/admin/product-drafts', productDrafts)
  .route('/', product)
  .route('/', productV2)
  .route('/', catalogPhotos)
  .route('/', squareCatalog)
  .route('/', inPersonSales)
  .route('/', userRouter)
  .route('/', printer)
  .route('/', paymentsRouter)
  .route('/', shoppingCart)
  .route('/', checkoutQuotes)
  .route('/', ordersRouter)
  .route('/', adminOrders)
  .route('/', notifications);

// Cache only generated documentation; generation never calls auth or provider handlers.
let reference: ReturnType<typeof generateSpecs> | undefined;
app.get('/open-api', async c => {
  reference ??= generateSpecs(app, {
    includeEmptyPaths: true,
    exclude: ['/open-api', '/docs'],
    documentation: referenceDocumentation,
  })
    .then(completeReference)
    .catch(error => {
      reference = undefined;
      throw error;
    });
  return c.json(await reference);
});
app.get(
  '/docs',
  Scalar({
    url: '/open-api',
    theme: 'fastify',
  }),
);
export default app;
export type App = typeof app;
