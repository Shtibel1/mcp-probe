import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

/** The next release of the clean server, with breaking and compatible changes. */
export function createEvolvedServer(): McpServer {
  const server = new McpServer({ name: 'clean-fixture', version: '2.0.0' }, { instructions: 'Look up users by id.' });
  const annotations = { readOnlyHint: true };
  const reply = () => ({ content: [{ type: 'text' as const, text: 'ok' }] });

  // Breaking: id becomes a string. Compatible: a new optional parameter.
  server.registerTool(
    'get_user',
    {
      description: 'Return a user profile as JSON for a numeric user id.',
      inputSchema: {
        id: z.string().describe('Numeric user id, e.g. 7'),
        fields: z.array(z.string()).optional().describe('Profile fields to return; all when omitted'),
      },
      annotations,
    },
    reply,
  );
  // Compatible: only the description changes.
  server.registerTool(
    'sum_numbers',
    {
      description: 'Add numbers and return the total.',
      inputSchema: { values: z.array(z.number()).describe('Numbers to add') },
      outputSchema: { total: z.number() },
      annotations,
    },
    () => ({ content: [], structuredContent: { total: 0 } }),
  );
  // Breaking: "sleep" is gone. Compatible: "search_users" is new.
  server.registerTool(
    'search_users',
    {
      description: 'Find users whose name contains a text.',
      inputSchema: { query: z.string().describe('Part of the name') },
      annotations,
    },
    reply,
  );
  server.registerTool(
    'read_env',
    { description: 'Return the PROBE_FIXTURE environment variable of the server.', annotations },
    reply,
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
  // Breaking: a second required argument.
  server.registerPrompt(
    'greet',
    {
      description: 'Greet someone by name.',
      argsSchema: { name: z.string().describe('Who to greet'), tone: z.string().describe('Formal or casual') },
    },
    ({ name, tone }) => ({ messages: [{ role: 'user', content: { type: 'text', text: `Say a ${tone} hello to ${name}` } }] }),
  );
  return server;
}
