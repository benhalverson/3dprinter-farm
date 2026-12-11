import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { bodyLimit } from 'hono/body-limit';
import { describeRoute } from 'hono-openapi';
import factory from '../factory';
import { catalogReader } from '../shopping/catalog';
import { catalogServer } from '../shopping/catalog-mcp';
import { MAX_BYTES } from '../shopping/contracts';
import { productOptions } from '../shopping/product-options';

const mcp = factory.createApp();
mcp.use('*', bodyLimit({ maxSize: MAX_BYTES }));
mcp.post(
  '/',
  describeRoute({
    tags: ['Shopping agent'],
    summary: 'Call the public catalog MCP server',
    description:
      'Stateless MCP Streamable HTTP for guest catalog search, item detail, fixed-material color options and the shopping app resource. Accept application/json and text/event-stream.',
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['jsonrpc', 'method'],
            properties: {
              jsonrpc: { type: 'string', enum: ['2.0'] },
              method: { type: 'string' },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'JSON-RPC response' },
      202: { description: 'Notification accepted' },
    },
  }),
  async c => {
    const server = catalogServer(catalogReader(c.env.DB), id =>
      productOptions(c.var.db, c.env, id),
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  },
);
mcp.all('/', c => {
  c.header('Allow', 'POST');
  return c.body(null, 405);
});
export default mcp;
