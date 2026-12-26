import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createCleanServer } from './clean-server.js';
import { createEvolvedServer } from './evolved-server.js';
import { createFlawedServer } from './flawed-server.js';

const servers = { clean: createCleanServer, evolved: createEvolvedServer, flawed: createFlawedServer };
const server = servers[process.argv[2] as keyof typeof servers]();
await server.connect(new StdioServerTransport());
