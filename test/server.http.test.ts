import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import pg from 'pg';
import { createHttpMcpApp, isLoopbackHost, listenHttp } from '../src/server/http.js';
import { loadConfig } from '../src/config.js';

test('HTTP transport gives each MCP session its own server', async () => {
  const pool = new pg.Pool({ max: 1 });
  const httpServer = createHttpMcpApp(pool).listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  assert.ok(address && typeof address !== 'string');

  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const clients = [new Client({ name: 'http-test-1', version: '1' }), new Client({ name: 'http-test-2', version: '1' })];
  try {
    await Promise.all(clients.map((client) => client.connect(new StreamableHTTPClientTransport(url))));
    const tools = await Promise.all(clients.map((client) => client.listTools()));
    assert.ok(tools.every((result) => result.tools.some((tool) => tool.name === 'search_documents')));

    const health = await fetch(new URL('/health', url));
    assert.equal(health.status, 200);
    assert.equal((await health.json()).activeSessions, 2);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    httpServer.close();
    await once(httpServer, 'close');
    await pool.end();
  }
});

test('the HTTP transport defaults to loopback and listens on the host it is given', async () => {
  assert.equal(loadConfig('/nonexistent/contract-rag.yaml').server.host, '127.0.0.1');
  const pool = new pg.Pool({ max: 1 });
  const httpServer = listenHttp(pool, loadConfig('/nonexistent/contract-rag.yaml').server.host, 0);
  await once(httpServer, 'listening');
  try {
    const address = httpServer.address();
    assert.ok(address && typeof address !== 'string');
    assert.equal(address.address, '127.0.0.1');
  } finally {
    httpServer.close();
    await once(httpServer, 'close');
    await pool.end();
  }
});

test('HTTP sessions are capped and idle ones are closed', async () => {
  const pool = new pg.Pool({ max: 1 });
  const httpServer = createHttpMcpApp(pool, '127.0.0.1', { maxSessions: 1, idleMs: 200 }).listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  assert.ok(address && typeof address !== 'string');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const activeSessions = async () => (await (await fetch(new URL('/health', url))).json()).activeSessions;
  const first = new Client({ name: 'http-cap-1', version: '1' });
  try {
    await first.connect(new StreamableHTTPClientTransport(url));
    const second = new Client({ name: 'http-cap-2', version: '1' });
    await assert.rejects(second.connect(new StreamableHTTPClientTransport(url)));
    assert.equal(await activeSessions(), 1);

    for (let i = 0; i < 50 && (await activeSessions()) > 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(await activeSessions(), 0);
  } finally {
    httpServer.close();
    httpServer.closeAllConnections();
    await once(httpServer, 'close');
    await pool.end();
  }
});

test('isLoopbackHost tells local-only hosts from reachable ones', () => {
  for (const h of ['127.0.0.1', '127.0.1.1', '::1', 'localhost', 'LOCALHOST']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['0.0.0.0', '::', '192.168.1.5', 'example.com']) assert.equal(isLoopbackHost(h), false, h);
});
