import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { config } from '../config.js';
import { createPool, ensureSchema } from '../db/index.js';
import { logError } from '../log.js';
import { isLoopbackHost, listenHttp } from './http.js';
import { createMcpServer } from './mcp.js';

// stdout carries the MCP protocol: log to stderr only.
process.on('unhandledRejection', (reason) => logError('unhandled rejection', reason, true));
process.on('uncaughtException', (err) => {
  logError('uncaught exception', err, true);
  process.exit(1);
});
const pool = createPool();
await ensureSchema(pool);

if (config.server.transport === 'http') {
  if (!isLoopbackHost(config.server.host)) {
    console.error(`WARNING: the HTTP endpoint listens on ${config.server.host} and has no authentication: anyone who can reach it can read the index. Use 127.0.0.1, or put an authenticating proxy in front.`);
  }
  const httpServer = listenHttp(pool, config.server.host, config.server.port, (err?: Error) => {
    // Express 5 passes listen errors (EADDRINUSE, ...) to this callback instead of throwing.
    if (err) {
      logError(`cannot listen on ${config.server.host}:${config.server.port}`, err, true);
      process.exit(1);
    }
    console.error(`${config.server.name} MCP server ready on HTTP ${config.server.host}:${config.server.port}`);
  });

  // Graceful shutdown
  process.on('SIGTERM', () => {
    console.error('SIGTERM received, shutting down HTTP server...');
    httpServer.close(() => {
      console.error('HTTP server closed');
      pool.end();
      process.exit(0);
    });
  });

  process.on('SIGINT', () => {
    console.error('SIGINT received, shutting down HTTP server...');
    httpServer.close(() => {
      console.error('HTTP server closed');
      pool.end();
      process.exit(0);
    });
  });
} else {
  // stdio transport (default)
  const server = createMcpServer(pool);
  await server.connect(new StdioServerTransport());
  console.error(`${config.server.name} MCP server ready on stdio`);
}
