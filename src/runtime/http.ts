import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

type Session = {
  server: Server;
  transport: StreamableHTTPServerTransport;
  posts: number;
  lastUsed: number;
};

const host = '127.0.0.1';
const maxSessions = 128;
const sessionIdleMs = 60 * 60 * 1000;

function reject(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }));
}

export async function listenLocalMcp(port: number, token: string, maxRequestBytes: number, newServer: () => Server, onError: () => void) {
  const expectedToken = Buffer.from(token);
  const sessions = new Map<string, Session>();
  let origin: URL;
  let shuttingDown = false;
  let closing: Promise<void> | undefined;
  const listener = createServer({ headersTimeout: 5000, requestTimeout: 15000 }, (request, response) => {
    void handle(request, response).catch(() => {
      onError();
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else reject(response, 500, 'Internal server error');
    });
  });
  listener.maxConnections = maxSessions * 2;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('Cache-Control', 'no-store');
    if (shuttingDown) return reject(response, 503, 'Server is shutting down');
    if (request.url !== '/mcp') return reject(response, 404, 'Not found');
    if (request.headers.host !== origin.host || (request.headers.origin !== undefined && request.headers.origin !== origin.origin)) {
      return reject(response, 403, 'Invalid Host or Origin');
    }
    const presented = Buffer.from(/^Bearer ([A-Za-z0-9_-]+)$/i.exec(request.headers.authorization ?? '')?.[1] ?? '');
    if (presented.length !== expectedToken.length || !timingSafeEqual(presented, expectedToken)) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      return reject(response, 401, 'Unauthorized');
    }
    const method = request.method;
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      response.setHeader('Allow', 'GET, POST, DELETE');
      return reject(response, 405, 'Method not allowed');
    }

    const sessionId = request.headers['mcp-session-id'];
    let session: Session;
    if (sessionId !== undefined) {
      const existing = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
      if (!existing?.transport.sessionId) return reject(response, 404, 'Session not found');
      session = existing;
    } else {
      if (method !== 'POST') return reject(response, 400, 'Mcp-Session-Id is required');
      if (sessions.size >= maxSessions) return reject(response, 503, 'MCP session limit reached');
      const id = randomUUID();
      const server = newServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => id, maxRequestBodySize: maxRequestBytes });
      session = { server, transport, posts: 0, lastUsed: Date.now() };
      sessions.set(id, session);
      server.onclose = () => { sessions.delete(id); };
      try { await server.connect(transport); }
      catch (error) { await server.close(); throw error; }
    }

    session.lastUsed = Date.now();
    if (method === 'POST') {
      session.posts++;
      response.once('close', () => { session.posts--; session.lastUsed = Date.now(); });
    }
    try {
      await session.transport.handleRequest(request, response);
    } finally {
      if (!session.transport.sessionId) await session.server.close();
    }
  }

  await new Promise<void>((resolve, rejectListen) => {
    listener.once('error', rejectListen);
    listener.listen({ port, host, exclusive: true }, () => {
      const address = listener.address() as AddressInfo;
      origin = new URL('http://' + host + ':' + address.port);
      listener.off('error', rejectListen);
      listener.on('error', onError);
      resolve();
    });
  });
  const reaper = setInterval(() => {
    const cutoff = Date.now() - sessionIdleMs;
    for (const session of sessions.values()) {
      if (!session.posts && session.lastUsed < cutoff) void session.server.close().catch(onError);
    }
  }, 60_000);
  reaper.unref();

  return {
    port: (listener.address() as AddressInfo).port,
    close() {
      if (!closing) {
        shuttingDown = true;
        clearInterval(reaper);
        const closedListener = new Promise<void>(resolve => listener.close(() => resolve()));
        // Closing an MCP session cancels its handlers and ends its SDK-managed streams.
        const closedSessions = [...sessions.values()].map(({ server }) => server.close());
        listener.closeAllConnections();
        closing = Promise.allSettled([closedListener, ...closedSessions]).then(() => {});
      }
      return closing;
    },
  };
}
