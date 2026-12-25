import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export interface HttpFixture {
  url: string;
  /** Sessions opened and not yet terminated by the client. */
  openSessions: () => number;
  close: () => Promise<void>;
}

/** Serves an MCP server over stateful Streamable HTTP on an ephemeral localhost port. */
export async function startHttp(create: () => McpServer | Server, bearer?: string): Promise<HttpFixture> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  const http = createServer(async (request, response) => {
    if (bearer && request.headers.authorization !== `Bearer ${bearer}`) {
      response.writeHead(401).end('unauthorized');
      return;
    }
    const id = request.headers['mcp-session-id'];
    let transport = typeof id === 'string' ? sessions.get(id) : undefined;
    if (!transport) {
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (sessionId) => void sessions.set(sessionId, created),
        onsessionclosed: (sessionId) => void sessions.delete(sessionId),
      });
      await create().connect(created);
      transport = created;
    }
    await transport.handleRequest(request, response);
  });

  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    openSessions: () => sessions.size,
    close: () =>
      new Promise((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      }),
  };
}
