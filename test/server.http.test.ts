import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import pg from 'pg';
import { createHttpMcpApp, isLoopbackHost, listenHttp } from '../src/server/http.js';
import { loadConfig } from '../src/config.js';

test('the HTTP endpoint serves old and new protocol clients at once, without sessions', async () => {
  const pool = new pg.Pool({ max: 1 });
  const httpServer = createHttpMcpApp(pool).listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  assert.ok(address && typeof address !== 'string');

  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const legacy = new Client({ name: 'http-2025', version: '1' });
  const modern = new Client({ name: 'http-2026', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  try {
    await Promise.all([legacy, modern].map((client) => client.connect(new StreamableHTTPClientTransport(url))));
    assert.equal(modern.getNegotiatedProtocolVersion(), '2026-07-28');
    assert.notEqual(legacy.getNegotiatedProtocolVersion(), '2026-07-28');
    const tools = await Promise.all([legacy, modern].map((client) => client.listTools()));
    assert.ok(tools.every((result) => result.tools.some((tool) => tool.name === 'search_documents')));
    const { prompts } = await modern.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name).sort(), ['impact', 'reuse-check', 'unused-code']);
    assert.equal((await fetch(new URL('/health', url))).status, 200);
  } finally {
    await Promise.all([legacy, modern].map((client) => client.close()));
    httpServer.close();
    httpServer.closeAllConnections();
    await once(httpServer, 'close');
    await pool.end();
  }
});

test('the HTTP endpoint refuses a request from another web origin', async () => {
  const pool = new pg.Pool({ max: 1 });
  const httpServer = createHttpMcpApp(pool).listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const address = httpServer.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/mcp`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 403);
  } finally {
    httpServer.close();
    httpServer.closeAllConnections();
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

test('isLoopbackHost tells local-only hosts from reachable ones', () => {
  for (const h of ['127.0.0.1', '127.0.1.1', '::1', 'localhost', 'LOCALHOST']) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ['0.0.0.0', '::', '192.168.1.5', 'example.com']) assert.equal(isLoopbackHost(h), false, h);
});
