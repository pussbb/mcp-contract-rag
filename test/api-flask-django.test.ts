import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';
import { resolveEndpoints, type ApiFacts, type EndpointRecord } from '../src/parser/api.js';
import { runExtractor } from '../src/parser/external.js';
import { createResolver } from '../src/parser/resolve.js';
import { joinFlask, parseUrl } from '../src/parser/web-views.js';

const EXTRACTOR = fileURLToPath(new URL('../src/parser/python/extract.py', import.meta.url));
const skip = spawnSync(config.languages.python.command, ['--version']).status === 0 ? false : 'python not available';

async function resolve(files: Record<string, string>) {
  const out = await runExtractor(config.languages.python.command, [EXTRACTOR], files);
  const facts = new Map<string, ApiFacts>();
  for (const [file, r] of Object.entries(out)) if (r.api) facts.set(file, r.api);
  return resolveEndpoints(facts, createResolver('/nonexistent-root', new Set(Object.keys(files))));
}

function fixture(name: string): Record<string, string> {
  const root = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.py'));
  return Object.fromEntries(files.map((f) => [f.split(path.sep).join('/'), readFileSync(path.join(root, f), 'utf8')]));
}

const routes = (e: EndpointRecord[]) => e.map((x) => `${x.method} ${x.route}${x.mounted ? '' : ' (unmounted)'}`).sort();
const params = (e: EndpointRecord) => e.params.map((p) => [p.name, p.in, p.type ?? '', p.required]);

// The expected lists were compared with the URL maps of the running apps (Flask 3.1, Django 6.1, REST framework 3.18).
describe('Flask endpoint extraction', { skip }, () => {
  it('finds the routes of the running app', async () => {
    const { endpoints } = await resolve(fixture('flask-app'));
    assert.deepEqual(routes(endpoints), [
      'DELETE /api/v1/{lang}/items/{item_id}',
      'GET /',
      'GET /admin-home',
      'GET /api/v1/{lang}/health',
      'GET /api/v1/{lang}/items/{item_id}',
      'GET /api/v1/{lang}/report',
      'GET /api/v1/{lang}/rest/todos',
      'GET /api/v1/{lang}/rest/todos/{todo_id}',
      'GET /auth',
      'GET /auth/login',
      'GET /auth/me/',
      'GET /auth/users/{user_id}',
      'GET /catalog/{slug}',
      'POST /api/v1/{lang}/report',
      'POST /auth/login',
      'POST /ping',
      'PUT /api/v1/{lang}/rest/todos',
      'PUT /api/v1/{lang}/rest/todos/{todo_id}',
    ]);
  });

  it('reads parameters, guards, handler and description', async () => {
    const { endpoints: e } = await resolve(fixture('flask-app'));
    const login = e.find((x) => x.handler === 'login')!;
    assert.deepEqual(params(login), [['username', 'form', '', true], ['next', 'query', '', false]]);
    assert.equal(login.description, 'Sign in.');
    const user = e.find((x) => x.handler === 'user')!;
    assert.deepEqual(params(user), [['user_id', 'path', 'int', true], ['X-Trace', 'header', '', false]]);
    assert.deepEqual(user.dependencies, ['login_required']);
    const item = e.find((x) => x.handler === 'ItemAPI.delete')!;
    assert.deepEqual(params(item), [['lang', 'path', 'str', true], ['item_id', 'path', 'UUID', true]]);
    assert.equal(item.description, 'Delete an item.');
    assert.equal(item.path, 'shop/api/__init__.py');
  });

  it('handles unregistered blueprints, computed prefixes and class routes', async () => {
    const { endpoints } = await resolve({
      'a.py': 'from flask import Blueprint\nbp = Blueprint("a", __name__, url_prefix="/a")\n@bp.route("/x")\ndef x(): ...\n@bp.route(PATH)\ndef computed(): ...\n',
      'b.py': 'from flask import Flask\nfrom flask_smorest import Blueprint\nfrom flask.views import MethodView\napp = Flask(__name__)\nblp = Blueprint("b", __name__)\n@blp.route("/pets")\nclass Pets(MethodView):\n    def post(self): ...\napp.register_blueprint(blp, url_prefix=settings.PREFIX)\n',
    });
    assert.deepEqual(routes(endpoints), ['GET /a/x (unmounted)', 'POST /pets']);
  });

  it('leaves `route` decorators of other libraries alone', async () => {
    const { endpoints } = await resolve({ 'a.py': 'from other import thing\n@thing.route("/x")\ndef x(): ...\n' });
    assert.deepEqual(endpoints, []);
  });
});

describe('Django endpoint extraction', { skip }, () => {
  const api = (version: string) => [
    `GET /api/${version}/post-list/`, `POST /api/${version}/post-list/`, `POST /api/${version}/login/`,
    `GET /api/${version}/posts/`, `POST /api/${version}/posts/`, `GET /api/${version}/posts/{slug}/`, `PATCH /api/${version}/posts/{slug}/`,
    `POST /api/${version}/posts/{slug}/publish/`, `PATCH /api/${version}/posts/{slug}/publish/`, `GET /api/${version}/posts/by-year/{year}/`,
    `GET /api/${version}/tag/{pk}/`, `GET /api/${version}/tags`, `GET /api/${version}/tags/{pk}`,
  ];

  it('finds the routes of the running project', async () => {
    const { endpoints } = await resolve(fixture('django-app'));
    assert.deepEqual(routes(endpoints), [
      ...api('v1'), ...api('v2'),
      'GET /',
      'GET /blog/',
      'GET /blog/post/create/',
      'POST /blog/post/create/',
      'POST /credit/charge/',
      'GET /{language_code}/about/',
      'ANY /{page_slug}-{page_id}/history/',
      'GET /{page_slug}-{page_id}/edit/',
      'POST /{page_slug}-{page_id}/edit/',
      'ANY /comments/page-{page_number}/',
      'ANY /archive/{arg1}/',
    ].sort());
  });

  it('follows views through packages, base classes and decorators', async () => {
    const { endpoints: e } = await resolve(fixture('django-app'));
    const get = e.find((x) => x.handler === 'EditView.get')!;
    assert.equal(get.description, 'Show the form.');
    assert.deepEqual(get.dependencies, ['login_required', 'LoginRequiredMixin']);
    assert.deepEqual(params(e.find((x) => x.handler === 'EditView.post')!), [['page_slug', 'path', 'str', true], ['page_id', 'path', 'int', true], ['title', 'form', '', true]]);
    assert.deepEqual(params(e.find((x) => x.handler === 'history')!).at(-1), ['since', 'query', '', false]);
    assert.equal(e.find((x) => x.handler === 'PostListView.get')!.path, 'blog/views/pages.py');
    assert.equal(e.find((x) => x.handler === 'TemplateView')!.path, 'config/urls.py');
  });

  it('reads viewsets: permissions, actions and serializers', async () => {
    const { endpoints, models } = await resolve(fixture('django-app'));
    const e = endpoints.filter((x) => x.route.startsWith('/api/v1/'));
    const create = e.find((x) => x.handler === 'PostViewSet.create')!;
    assert.deepEqual([create.bodyModel, create.responseModel, create.dependencies], ['PostSerializer', 'PostSerializer', ['IsAuthenticated']]);
    const list = e.find((x) => x.handler === 'PostViewSet.list')!;
    assert.deepEqual([list.bodyModel, list.responseModel, list.description], [null, 'PostSerializer', 'List posts.']);
    for (const handler of ['PostViewSet.publish', 'PostViewSet.republish']) {
      const action = e.find((x) => x.handler === handler)!;
      assert.deepEqual([action.dependencies, action.bodyModel], [['AllowAny'], null]);
    }
    assert.deepEqual(models.find((m) => m.name === 'PostSerializer')!.fields.map((f) => [f.name, f.type, f.required, f.description]), [
      ['id', 'IntegerField', false, null], ['title', 'CharField', true, 'Headline.'],
    ]);
  });

  it('takes ROOT_URLCONF as the root, and lists model serializer fields', async () => {
    const { endpoints, models } = await resolve({
      'settings.py': 'ROOT_URLCONF = "main"\n',
      'main.py': 'from django.urls import path\nimport shop.views\nurlpatterns = [path("a/", shop.views.a)]\n',
      'old.py': 'from django.urls import path\nfrom shop import views\nurlpatterns = [path("b/", views.a)]\n',
      'shop/__init__.py': '',
      'shop/views.py': 'def a(request): ...\n',
      'shop/serializers.py': 'from rest_framework import serializers\nclass CarSerializer(serializers.ModelSerializer):\n    class Meta:\n        model = Car\n        fields = ["id", "plate"]\n',
    });
    assert.deepEqual(routes(endpoints), ['ANY /a/', 'ANY /b/ (unmounted)']);
    assert.ok(endpoints.every((e) => e.path === 'shop/views.py'));
    assert.deepEqual(models[0]!.fields.map((f) => [f.name, f.type]), [['id', 'Car.id'], ['plate', 'Car.plate']]);
  });

  it('survives URLconfs that include each other', async () => {
    const { endpoints } = await resolve({
      'a.py': 'from django.urls import include, path\nurlpatterns = [path("b/", include("b")), path("x/", x)]\n',
      'b.py': 'from django.urls import include, path\nurlpatterns = [path("a/", include("a"))]\n',
    });
    assert.ok(endpoints.length >= 1);
  });
});

describe('URL syntaxes', () => {
  it('writes parameters as {name}', () => {
    assert.equal(parseUrl('/u/<int:id>/<name>', 'flask').text, '/u/{id}/{name}');
    assert.equal(parseUrl('/<any(a, b):kind>/<string(length=2):lang>', 'flask').text, '/{kind}/{lang}');
    assert.deepEqual(parseUrl('<yyyy:year>/', 'django').params, [{ name: 'year', in: 'path', type: 'yyyy', required: true }]);
    assert.equal(parseUrl('^a/(?P<x>[()\\]]+)/(b|c)/v1\\.0/?$', 'regex').text, 'a/{x}/b|c/v1.0/');
    assert.equal(parseUrl('^page-([0-9]+)/$', 'regex').text, 'page-{arg1}/');
  });

  it('joins Flask prefixes with one slash', () => {
    assert.equal(joinFlask('/api/', '/x'), '/api/x');
    assert.equal(joinFlask('/api', ''), '/api');
    assert.equal(joinFlask('', '/x'), '/x');
  });
});
