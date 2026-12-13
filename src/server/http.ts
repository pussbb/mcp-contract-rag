import type { Request, Response } from 'express';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { logError } from '../log.js';
import { createMcpServer } from './mcp.js';

export interface SessionLimits {
  /** Most sessions open at once. */
  maxSessions: number;
  /** Close a session after this many ms without a request; 0 disables. */
  idleMs: number;
}

const DEFAULT_LIMITS: SessionLimits = { maxSessions: config.server.maxSessions, idleMs: config.server.sessionIdleMs };

/** Create the stateful Streamable HTTP endpoint, using one MCP server per session. */
export function createHttpMcpApp(pool: pg.Pool, host = '127.0.0.1', limits: SessionLimits = DEFAULT_LIMITS) {
  const app = createMcpExpressApp({ host });
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const lastSeen = new Map<string, number>();

  if (limits.idleMs > 0) {
    const sweep = setInterval(() => {
      const cutoff = Date.now() - limits.idleMs;
      for (const [id, seen] of lastSeen) {
        if (seen < cutoff) void transports.get(id)?.close().catch((err) => logError(`closing idle session ${id} failed`, err, true));
      }
    }, Math.min(Math.max(limits.idleMs / 2, 10), 60_000));
    sweep.unref();
  }

  app.all('/mcp', async (req: Request, res: Response) => {
    try {
      await handleMcp(req, res);
    } catch (err) {
      logError(`HTTP ${req.method} /mcp failed`, err, true);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: req.body?.id ?? null });
    }
  });

  async function handleMcp(req: Request, res: Response): Promise<void> {
    const header = req.headers['mcp-session-id'];
    const sessionId = typeof header === 'string' ? header : undefined;
    let transport = sessionId ? transports.get(sessionId) : undefined;

    if (sessionId && !transport) {
      res.status(404).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session not found' },
        id: req.body?.id ?? null,
      });
      return;
    }

    if (sessionId && transport) lastSeen.set(sessionId, Date.now());

    if (!transport) {
      if (req.method !== 'POST' || req.body?.method !== 'initialize') {
        res.status(400).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'A new MCP session must start with an initialize request' },
          id: req.body?.id ?? null,
        });
        return;
      }

      if (transports.size >= limits.maxSessions) {
        res.status(503).json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Too many open sessions; try again later' },
          id: req.body?.id ?? null,
        });
        return;
      }

      const server = createMcpServer(pool);
      let newTransport: StreamableHTTPServerTransport;
      newTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => {
          transports.set(id, newTransport);
          lastSeen.set(id, Date.now());
        },
      });
      newTransport.onclose = () => {
        const id = newTransport.sessionId;
        if (id && transports.get(id) === newTransport) {
          transports.delete(id);
          lastSeen.delete(id);
        }
      };
      await server.connect(newTransport);
      transport = newTransport;
    }

    await transport.handleRequest(req, res, req.body);
  }

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', transport: 'http', activeSessions: transports.size });
  });

  return app;
}

/** True when `host` only accepts connections from this machine. */
export const isLoopbackHost = (host: string): boolean => ['127.0.0.1', '::1', 'localhost'].includes(host.toLowerCase()) || host.startsWith('127.');

/** Start the HTTP endpoint on `host:port`. The host is always passed to `listen`: omitting it binds every interface. */
export function listenHttp(pool: pg.Pool, host: string, port: number, onListening?: (err?: Error) => void, limits?: SessionLimits) {
  return createHttpMcpApp(pool, host, limits).listen(port, host, onListening);
}
