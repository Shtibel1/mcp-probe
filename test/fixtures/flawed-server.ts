import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const PAGE_SIZE = 2;

const TOOLS: unknown[] = [
  { name: 'lookup', description: 'Look up a record by its key.', inputSchema: { type: 'object' } },
  { name: 'lookup', description: 'Look up a record by its key.', inputSchema: { type: 'object' } },
  { name: 'bad name!', description: 'Search', inputSchema: { type: 'string' } },
  { name: 'no_description', inputSchema: { type: 'object', properties: {}, required: ['ghost'] } },
  {
    name: 'long_winded',
    description: 'This sentence repeats itself without adding information. '.repeat(20),
    inputSchema: { type: 'object', properties: { ids: { type: 'array' } } },
  },
];

/**
 * A server that breaks the lint rules. `McpServer` refuses to register most of
 * these definitions, so this uses the low-level API. It pages its tools and,
 * despite declaring resources, does not implement resources/templates/list.
 */
export function createFlawedServer(): Server {
  const server = new Server(
    { name: 'flawed-fixture', version: '0.0.1' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
    const start = Number(params?.cursor ?? 0);
    const end = start + PAGE_SIZE;
    return { tools: TOOLS.slice(start, end), ...(end < TOOLS.length && { nextCursor: String(end) }) };
  });
  server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [{ uri: 'raw://dump', name: 'dump' }] }));
  server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: [{ name: 'mystery' }] }));
  server.setRequestHandler(CallToolRequestSchema, () => {
    throw new Error('lookup exploded');
  });
  return server;
}
