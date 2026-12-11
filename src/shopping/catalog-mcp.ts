import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  catalogItemSchema,
  type CatalogQuery,
  type CatalogReader,
} from './catalog';
import { catalogAppHtml, catalogAppMime, catalogAppUri } from './catalog-app';
import type { productOptions } from './product-options';

type Options = (id: number) => ReturnType<typeof productOptions>;
const id = z.number().int().positive().safe();
const readOnly = { readOnlyHint: true, destructiveHint: false };
const ui = { ui: { resourceUri: catalogAppUri } };

function result(value: Record<string, unknown>) {
  return {
    structuredContent: value,
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  };
}

export function catalogServer(read: CatalogReader, options: Options) {
  const server = new McpServer({ name: 'lulu-catalog', version: '1.0.0' });
  async function records(query: CatalogQuery) {
    try {
      return result({ items: await read(query) });
    } catch {
      throw new Error('Catalog unavailable');
    }
  }
  server.registerTool(
    'catalog_list',
    {
      description: 'List public parts',
      inputSchema: z.object({}).strict(),
      annotations: readOnly,
    },
    () => records({ name: 'catalog_list', arguments: {} }),
  );
  server.registerTool(
    'catalog_search',
    {
      description: 'Find parts by name or description',
      inputSchema: z
        .object({ query: z.string().trim().min(1).max(128) })
        .strict(),
      annotations: readOnly,
    },
    args => records({ name: 'catalog_search', arguments: args }),
  );
  server.registerTool(
    'catalog_detail',
    {
      description: 'Read one public part',
      inputSchema: z.object({ id }).strict(),
      annotations: readOnly,
    },
    args => records({ name: 'catalog_detail', arguments: args }),
  );
  server.registerTool(
    'selection_options',
    {
      description: 'Available colors for the fixed material of a part',
      inputSchema: z.object({ productId: id }).strict(),
      annotations: readOnly,
      _meta: ui,
    },
    async ({ productId }) => {
      const selection = await options(productId).catch(() => {
        throw new Error('Color availability unavailable');
      });
      if (!selection) throw new Error('No configurable product found');
      return result(selection.view);
    },
  );
  server.registerResource(
    'Lulu color selection',
    catalogAppUri,
    { mimeType: catalogAppMime },
    () => ({
      contents: [
        { uri: catalogAppUri, mimeType: catalogAppMime, text: catalogAppHtml },
      ],
    }),
  );
  return server;
}

/** The budgeted model uses the same registered tools inside the Worker. */
export async function readCatalogTool(server: McpServer, query: CatalogQuery) {
  const client = new Client({ name: 'pit-bench-model', version: '1.0.0' });
  const [host, service] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(service);
    await client.connect(host);
    const response = await client.callTool(query);
    return z
      .object({ items: z.array(catalogItemSchema) })
      .parse(response.structuredContent).items;
  } finally {
    await client.close();
    await server.close();
  }
}
