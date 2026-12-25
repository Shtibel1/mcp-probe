import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createCleanServer } from './clean-server.js';
import { createFlawedServer } from './flawed-server.js';

const server = process.argv[2] === 'flawed' ? createFlawedServer() : createCleanServer();
await server.connect(new StdioServerTransport());
