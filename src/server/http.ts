import type { Request, Response } from 'express';
import { createMcpExpressApp } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import type pg from 'pg';
import { logError } from '../log.js';
import type { Plugin } from '../plugins/types.js';
import { createMcpServer } from './mcp.js';

/**
 * Create the stateless Streamable HTTP endpoint. Every request gets its own server instance over the shared pool, so
 * there are no sessions to track. It serves clients of the 2026-07-28 protocol and older ones that send `initialize`.
 */
export function createHttpMcpApp(pool: pg.Pool, host = '127.0.0.1', plugins: Plugin[] = []) {
  const app = createMcpExpressApp({ host });
  const handler = toNodeHandler(createMcpHandler(() => createMcpServer(pool, plugins), {
    onerror: (err) => logError('HTTP /mcp', err),
  }));

  app.all('/mcp', async (req: Request, res: Response) => {
    try {
      await handler(req, res, req.body);
    } catch (err) {
      logError(`HTTP ${req.method} /mcp failed`, err, true);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: req.body?.id ?? null });
    }
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', transport: 'http' });
  });

  return app;
}

/** True when `host` only accepts connections from this machine. */
export const isLoopbackHost = (host: string): boolean => ['127.0.0.1', '::1', 'localhost'].includes(host.toLowerCase()) || host.startsWith('127.');

/** Start the HTTP endpoint on `host:port`. The host is always passed to `listen`: omitting it binds every interface. */
export function listenHttp(pool: pg.Pool, host: string, port: number, onListening?: (err?: Error) => void, plugins?: Plugin[]) {
  return createHttpMcpApp(pool, host, plugins).listen(port, host, onListening);
}
