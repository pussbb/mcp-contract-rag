import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';
import { resolveEndpoints, type ApiFacts } from '../src/parser/api.js';
import { runExtractor } from '../src/parser/external.js';
import { createResolver } from '../src/parser/resolve.js';

const EXTRACTOR = fileURLToPath(new URL('../src/parser/python/extract.py', import.meta.url));
const ROOT = fileURLToPath(new URL('./fixtures/fastapi-app', import.meta.url));
const skip = spawnSync(config.languages.python.command, ['--version']).status === 0 ? false : 'python not available';

async function demo() {
  const names = (readdirSync(ROOT, { recursive: true }) as string[]).filter((f) => f.endsWith('.py'));
  const files = Object.fromEntries(names.map((f) => [f.split(path.sep).join('/'), readFileSync(path.join(ROOT, f), 'utf8')]));
  const facts = new Map<string, ApiFacts>();
  for (const [file, r] of Object.entries(await runExtractor(config.languages.python.command, [EXTRACTOR], files))) {
    assert.equal(r.error, undefined, file);
    if (r.api) facts.set(file, r.api);
  }
  const { endpoints, models } = resolveEndpoints(facts, createResolver(ROOT, new Set(Object.keys(files))));
  const get = (method: string, route: string) => {
    const hit = endpoints.find((e) => e.method === method && e.route === route);
    assert.ok(hit, `${method} ${route}`);
    return hit;
  };
  return { endpoints, models, get };
}

// The routes, parameters and tags were compared with the OpenAPI schema of the running app (FastAPI 0.168).
describe('FastAPI demo project', { skip }, () => {
  it('finds the routes of the running app, and the router nobody includes', async () => {
    const { endpoints } = await demo();
    const items = (prefix: string) => [
      `GET ${prefix}/items/`, `POST ${prefix}/items/`, `GET ${prefix}/items/{item_id}`, `PUT ${prefix}/items/{item_id}`,
      `PATCH ${prefix}/items/{item_id}`, `POST ${prefix}/items/{item_id}/photo`,
    ];
    assert.deepEqual(endpoints.map((e) => `${e.method} ${e.route}${e.mounted ? '' : ' (unmounted)'}`).sort(), [
      ...items('/api/v1'), ...items('/legacy'),
      'GET /',
      'GET /health',
      'HEAD /health',
      'GET /api/v1/users/me',
      'GET /api/v1/users/{user_id}/files/{file_path:path}',
      'GET /api/v1/admin/reports/{year}',
      'DELETE /api/v1/admin/reports/{year}',
      'GET /orphan/lost (unmounted)',
    ].sort());
  });

  it('reads parameters with their kind and description', async () => {
    const { get } = await demo();
    const params = (method: string, route: string) => get(method, route).params.map((p) => [p.name, p.in, p.required, p.description ?? '']);
    assert.deepEqual(params('GET', '/api/v1/items/'), [
      ['q', 'query', false, 'Filter by name.'], ['limit', 'query', false, 'Page size.'], ['color', 'query', false, ''], ['session', 'cookie', false, ''],
    ]);
    assert.deepEqual(params('POST', '/api/v1/items/{item_id}/photo'), [['item_id', 'path', true, ''], ['photo', 'file', true, 'JPEG or PNG.']]);
    assert.deepEqual(params('GET', '/api/v1/users/{user_id}/files/{file_path:path}'), [['user_id', 'path', true, ''], ['file_path', 'path', true, '']]);
  });

  it('reads models, tags, flags and route dependencies', async () => {
    const { get, models } = await demo();
    const create = get('POST', '/legacy/items/');
    assert.deepEqual([create.bodyModel, create.responseModel, create.dependencies, create.tags], ['ItemIn', 'ItemOut', ['get_current_user'], ['legacy', 'items']]);
    assert.equal(get('GET', '/api/v1/items/').responseModel, 'ItemOut'); // list[ItemOut]
    assert.equal(get('GET', '/api/v1/items/{item_id}').responseModel, 'ItemOut'); // from the return annotation
    assert.equal(get('PATCH', '/api/v1/items/{item_id}').deprecated, true);
    const report = get('GET', '/api/v1/admin/reports/{year}');
    assert.deepEqual([report.dependencies, report.tags, report.path], [['require_admin'], ['admin', 'reports'], 'app/routers/admin/reports.py']);
    assert.deepEqual(models.find((m) => m.name === 'ItemIn')!.fields.map((f) => [f.name, f.required]), [['price', true], ['tags', false], ['note', false]]);
  });

  it('adds the dependencies of a router to its endpoints', async () => {
    const { get } = await demo();
    assert.deepEqual(get('GET', '/api/v1/users/{user_id}/files/{file_path:path}').dependencies, ['deps.get_current_user']);
    assert.deepEqual(get('GET', '/api/v1/users/me').dependencies, ['deps.get_current_user']); // also declared by the handler
    assert.deepEqual(get('GET', '/health').dependencies, []);
  });
});
