import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

/** A server that follows every lint rule. */
export function createCleanServer(): McpServer {
  const server = new McpServer({ name: 'clean-fixture', version: '1.2.3' }, { instructions: 'Look up users by id.' });
  const readOnly = { readOnlyHint: true };

  server.registerTool(
    'get_user',
    {
      description: 'Return a user profile as JSON for a numeric user id.',
      inputSchema: { id: z.number().int().describe('Numeric user id, e.g. 7') },
      annotations: readOnly,
    },
    async ({ id }) => {
      if (id > 100) return { isError: true, content: [{ type: 'text', text: `User ${id} not found` }] };
      const user = { id, name: 'דנה', tags: ['admin', 'ops'], manager: null };
      return { content: [{ type: 'text', text: JSON.stringify(user) }] };
    },
  );
  server.registerTool(
    'sum_numbers',
    {
      description: 'Add a list of numbers and return the total.',
      inputSchema: { values: z.array(z.number()).describe('Numbers to add') },
      outputSchema: { total: z.number() },
      annotations: readOnly,
    },
    async ({ values }) => ({
      content: [],
      structuredContent: { total: values.reduce((total, value) => total + value, 0) },
    }),
  );
  server.registerTool(
    'sleep',
    {
      description: 'Wait for a number of milliseconds, then reply.',
      inputSchema: { ms: z.number().describe('Delay in milliseconds') },
      annotations: readOnly,
    },
    async ({ ms }) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { content: [{ type: 'text', text: 'awake' }] };
    },
  );
  server.registerTool(
    'read_env',
    {
      description: 'Return the PROBE_FIXTURE environment variable of the server.',
      annotations: readOnly,
    },
    async () => ({ content: [{ type: 'text', text: process.env.PROBE_FIXTURE ?? 'unset' }] }),
  );

  server.registerResource(
    'config',
    'config://app',
    { description: 'Application configuration.', mimeType: 'application/json' },
    async (uri) => ({ contents: [{ uri: uri.href, text: '{"env":"test"}' }] }),
  );
  server.registerResource(
    'user',
    new ResourceTemplate('users://{id}', { list: undefined }),
    { description: 'User profile by id.' },
    async (uri, { id }) => ({ contents: [{ uri: uri.href, text: `user ${String(id)}` }] }),
  );
  server.registerPrompt(
    'greet',
    { description: 'Greet someone by name.', argsSchema: { name: z.string().describe('Who to greet') } },
    ({ name }) => ({ messages: [{ role: 'user', content: { type: 'text', text: `Say hello to ${name}` } }] }),
  );
  return server;
}
