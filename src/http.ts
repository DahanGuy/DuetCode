import { randomUUID } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import express, { type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { OwnerAuth } from './auth.js';
import type { App } from './server.js';

const IDLE_MS = 24 * 60 * 60_000;

export function createHttpApp(app: App, auth: OwnerAuth, publicUrl: URL): express.Express {
  const resource = new URL('/mcp', publicUrl);
  const web = express();
  web.disable('x-powered-by');
  web.set('trust proxy', 'loopback'); // the tunnel client runs on this machine
  web.use(mcpAuthRouter({ provider: auth, issuerUrl: publicUrl, resourceServerUrl: resource, resourceName: 'DuetCode' }));
  web.post('/pair', rateLimit({ windowMs: 15 * 60_000, limit: 20 }), express.urlencoded({ extended: false, limit: '10kb' }), auth.approve);

  const transports = new Map<string, { transport: StreamableHTTPServerTransport; seen: number }>();
  setInterval(() => {
    for (const { transport, seen } of transports.values()) if (Date.now() - seen > IDLE_MS) void transport.close();
  }, 60 * 60_000).unref();

  const guard = requireBearerAuth({ verifier: auth, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource) });
  web.all('/mcp', guard, express.json({ limit: '20mb' }), async (req: Request, res: Response) => {
    const id = req.header('mcp-session-id');
    const known = id ? transports.get(id) : undefined;
    if (known) {
      known.seen = Date.now();
      return known.transport.handleRequest(req, res, req.body);
    }
    if (id || !isInitializeRequest(req.body)) {
      // 404 tells the client to start over, as it must after DuetCode restarts.
      return void res.status(id ? 404 : 400).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: id ? 'Session not found' : 'Initialize first' } });
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      enableJsonResponse: true, // quick tunnels do not carry event streams
      onsessioninitialized: (created) => void transports.set(created, { transport, seen: Date.now() }),
    });
    const server = app.createServer();
    const detach = server.onclose;
    await server.connect(transport);
    server.onclose = () => {
      detach?.();
      if (transport.sessionId) transports.delete(transport.sessionId);
    };
    return transport.handleRequest(req, res, req.body);
  });
  return web;
}

export function listen(handler: { current: express.Express | null }, server: HttpServer, port: number): Promise<number> {
  server.on('request', (req, res) => {
    if (handler.current) handler.current(req, res);
    else res.writeHead(503).end();
  });
  // Longer than proxies keep idle connections, so that none is closed just as it is used again.
  server.keepAliveTimeout = 10 * 60_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
}
