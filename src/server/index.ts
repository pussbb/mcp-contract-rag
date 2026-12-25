import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { config } from '../config.js';
import { createPool, ensureSchema } from '../db/index.js';
import { logError } from '../log.js';
import { closePlugins, loadPlugins } from '../plugins/loader.js';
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
const plugins = await loadPlugins(pool);

/** Runs `close` once on SIGINT or SIGTERM (or when the returned function is called), then releases the plugins and the pool. Exits after 5 s at the latest. */
function shutdownWith(close: () => Promise<void>): () => void {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), 5000).unref();
    void close()
      .then(() => closePlugins(plugins))
      .then(() => pool.end())
      .catch((err) => logError('shutdown', err))
      .finally(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return stop;
}

if (config.server.transport === 'http') {
  if (!isLoopbackHost(config.server.host)) {
    const exposed = plugins.length ? 'read the index and call the plugin tools' : 'read the index';
    console.error(`WARNING: the HTTP endpoint listens on ${config.server.host} and has no authentication: anyone who can reach it can ${exposed}. Use 127.0.0.1, or put an authenticating proxy in front.`);
  }
  const httpServer = listenHttp(pool, config.server.host, config.server.port, (err?: Error) => {
    // Express 5 passes listen errors (EADDRINUSE, ...) to this callback instead of throwing.
    if (err) {
      logError(`cannot listen on ${config.server.host}:${config.server.port}`, err, true);
      process.exit(1);
    }
    console.error(`${config.server.name} MCP server ready on HTTP ${config.server.host}:${config.server.port}`);
  }, plugins);
  shutdownWith(() => new Promise((resolve) => httpServer.close(() => resolve())));
} else {
  // Serves the 2026-07-28 protocol and older clients that send `initialize`, from the same factory.
  const handle = serveStdio(() => createMcpServer(pool, plugins), { onerror: (err) => logError('stdio', err) });
  // The client closing stdin ends the server; without this a running check would keep it alive.
  process.stdin.once('end', shutdownWith(() => handle.close()));
  console.error(`${config.server.name} MCP server ready on stdio`);
}
