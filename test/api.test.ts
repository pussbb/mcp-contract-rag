import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';
import { resolveEndpoints, baseType, type ApiFacts } from '../src/parser/api.js';
import { runExtractor } from '../src/parser/external.js';
import { createResolver } from '../src/parser/resolve.js';

const EXTRACTOR = fileURLToPath(new URL('../src/parser/python/extract.py', import.meta.url));
const skip = spawnSync(config.languages.python.command, ['--version']).status === 0 ? false : 'python not available';

const FILES: Record<string, string> = {
  'main.py': 'from fastapi import FastAPI\nfrom .routes import api as admin_api\nfrom .routes.ping import router as ping_router\napp = FastAPI()\napp.include_router(admin_api.api_router)\napp.include_router(ping_router, prefix="/health", tags=["ops"])\n',
  'routes/__init__.py': '',
  'routes/api.py': 'from fastapi import APIRouter\nfrom . import users\napi_router = APIRouter(prefix="/v3/admin")\napi_router.include_router(users.router)\n',
  'routes/ping.py': 'from fastapi import APIRouter\nrouter = APIRouter()\n@router.get("/ping", summary="Ping")\nasync def ping(): return 1\n',
  'routes/orphan.py': 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/orphan")\n@router.get("/x")\ndef x(): ...\n',
  'routes/users.py': `
from typing import Annotated, Optional
from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field
from .deps import get_admin, LimitParam

router = APIRouter(prefix="/users", tags=["admin: users"], dependencies=[Depends(get_admin)])

class UserIn(BaseModel):
    """New user."""
    email: str = Field(description="Login e-mail.")
    age: Optional[int] = Field(None, description="Age in years.")

class UserOut(BaseModel):
    id: int

@router.post("/", summary="Create user", response_model=UserOut, status_code=201)
async def create(request: Request, body: UserIn, admin=Depends(get_admin)):
    return 1

@router.get("/{user_id}", description="One user.")
async def one(user_id: int, q: Annotated[str, Query(description="Filter text.")] = "", limit: LimitParam = 5):
    return 1

@router.api_route("/bulk", methods=["PUT", "PATCH"], deprecated=True)
def bulk(): ...
`,
  'routes/deps.py': 'from typing import Annotated\nfrom fastapi import Query\nLimitParam = Annotated[int, Query(description="Page size.")]\ndef get_admin(): ...\n',
};

async function endpoints() {
  const out = await runExtractor(config.languages.python.command, [EXTRACTOR], FILES);
  const facts = new Map<string, ApiFacts>();
  for (const [file, r] of Object.entries(out)) if (r.api) facts.set(file, r.api);
  return resolveEndpoints(facts, createResolver('/nonexistent-root', new Set(Object.keys(FILES))));
}

describe('FastAPI endpoint extraction', () => {
  it('joins include_router and router prefixes across files', { skip }, async () => {
    const { endpoints: e } = await endpoints();
    const routes = e.map((x) => `${x.method} ${x.route}${x.mounted ? '' : ' (unmounted)'}`);
    assert.deepEqual(routes, [
      'GET /health/ping',
      'POST /v3/admin/users/',
      'GET /v3/admin/users/{user_id}',
      'PATCH /v3/admin/users/bulk',
      'PUT /v3/admin/users/bulk',
      'GET /orphan/x (unmounted)',
    ].sort((a, b) => a.replace(/^\w+ /, '').localeCompare(b.replace(/^\w+ /, '')) || a.localeCompare(b)));
  });

  it('reads parameters, models, dependencies, tags and flags', { skip }, async () => {
    const { endpoints: e, models } = await endpoints();
    const create = e.find((x) => x.handler === 'create')!;
    assert.deepEqual(create.params.map((p) => [p.name, p.in]), [['body', 'body']]);
    assert.equal(create.bodyModel, 'UserIn');
    assert.equal(create.responseModel, 'UserOut');
    assert.equal(create.statusCode, '201');
    assert.deepEqual(create.dependencies.sort(), ['get_admin']);
    assert.deepEqual(create.tags, ['admin: users']);
    assert.equal(create.summary, 'Create user');

    const one = e.find((x) => x.handler === 'one')!;
    assert.deepEqual(one.params.map((p) => [p.name, p.in, p.description ?? '']), [['user_id', 'path', ''], ['q', 'query', 'Filter text.'], ['limit', 'query', 'Page size.']]);
    assert.equal(one.description, 'One user.');
    assert.ok(e.filter((x) => x.handler === 'bulk').every((x) => x.deprecated));
    assert.ok(e.find((x) => x.handler === 'ping')!.tags.includes('ops'));

    const user = models.find((m) => m.name === 'UserIn')!;
    assert.deepEqual(user.fields.map((f) => [f.name, f.required, f.description]), [['email', true, 'Login e-mail.'], ['age', false, 'Age in years.']]);
  });

  it('adds dependencies of the app, include and router above a route, per include', { skip }, async () => {
    const files = {
      'main.py': 'from fastapi import FastAPI, Depends\nfrom r import router\napp = FastAPI(dependencies=[Depends(log)])\napp.include_router(router, prefix="/a", dependencies=[Depends(auth)])\napp.include_router(router, prefix="/b", dependencies=COMMON)\napp.include_router(router, prefix="/c", dependencies=None)\n',
      'r.py': 'from fastapi import APIRouter, Depends, Security\nrouter = APIRouter(dependencies=[Security(scope, scopes=["x"])])\n@router.get("/x", dependencies=[Depends(own), Depends(log)])\ndef x(): ...\n',
    };
    const out = await runExtractor(config.languages.python.command, [EXTRACTOR], files);
    const facts = new Map(Object.entries(out).map(([file, r]) => [file, r.api!]));
    const { endpoints: e } = resolveEndpoints(facts, createResolver('/nonexistent-root', new Set(Object.keys(files))));
    assert.deepEqual(e.map((x) => [x.route, x.dependencies]), [
      ['/a/x', ['log', 'auth', 'scope', 'own']],
      ['/b/x', ['log', 'COMMON', 'scope', 'own']],
      ['/c/x', ['log', 'scope', 'own']],
    ]);
  });

  it('strips Optional and containers from a type', () => {
    assert.equal(baseType('Optional[list[Foo]]'), 'Foo');
    assert.equal(baseType('Foo | None'), 'Foo');
    assert.equal(baseType('int'), 'int');
  });
});
