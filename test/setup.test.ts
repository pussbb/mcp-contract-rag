import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { findConfigFile, loadConfig } from '../src/config.js';
import { HOOKS, installHooks } from '../src/hooks/install.js';
import { redact, registerPlugin, setConfigValue } from '../src/setup/config-cli.js';
import { addCommand, configText, detectServices, registerServer, schemaName } from '../src/setup/init.js';
import { detectLauncher } from '../src/setup/launcher.js';
import { version } from '../src/version.js';

const repo = path.resolve(import.meta.dirname, '..');
const project = () => mkdtempSync(path.join(tmpdir(), 'crag-setup-'));
const put = (dir: string, rel: string, text = '') => {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};
const installLocally = (dir: string) => put(dir, 'node_modules/mcp-contract-rag/dist/cli.js');
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

test('the local file overrides single keys, replaces lists and may set null', () => {
  const dir = project();
  const file = put(dir, 'contract-rag.yaml', 'database: { url: postgres://shared/x, schema: team }\ntriage: { temperature: 1 }\nservices: [{ name: a }, { name: b }]\n');
  put(dir, 'contract-rag.local.yaml', 'database: { url: postgres://mine/x }\ntriage: { temperature: null }\nsearch:\nservices: [{ name: only }]\n');
  const cfg = loadConfig(file);
  assert.equal(cfg.database.url, 'postgres://mine/x');
  assert.equal(cfg.database.schema, 'team');
  assert.equal(cfg.triage.temperature, null);
  assert.equal(cfg.search.tier1Limit, 12);
  assert.deepEqual(cfg.services.map((s) => s.name), ['only']);
});

test('the config is found from a subdirectory, but not above the git repository', () => {
  const dir = project();
  const file = put(dir, 'contract-rag.yaml');
  mkdirSync(path.join(dir, 'a/b'), { recursive: true });
  assert.equal(findConfigFile(path.join(dir, 'a/b')), file);
  mkdirSync(path.join(dir, 'a/.git'));
  assert.equal(findConfigFile(path.join(dir, 'a/b')), null);
});

test('the generated config is valid and has a schema of its own', () => {
  const dir = path.join(project(), 'My App!');
  put(dir, 'api/pyproject.toml');
  put(dir, 'packages/web/package.json', '{}');
  const cfg = loadConfig(put(dir, 'contract-rag.yaml', configText(dir)));
  assert.equal(cfg.database.schema, 'contract_rag_my_app');
  assert.deepEqual(cfg.services.map((s) => [s.name, path.relative(dir, s.root)]), [['api', 'api'], ['web', 'packages/web']]);
  assert.ok(schemaName(`/x/${'long-'.repeat(30)}`).length <= 63);
});

test('a project with its own src is one service; equal folder names get their path', () => {
  const single = project();
  put(single, 'src/index.ts');
  put(single, 'docs-site/package.json', '{}');
  assert.deepEqual(detectServices(single), [{ name: path.basename(single), root: '.' }]);
  const multi = project();
  put(multi, 'apps/core/package.json', '{}');
  put(multi, 'packages/core/package.json', '{}');
  assert.deepEqual(detectServices(multi).map((s) => s.name), ['apps-core', 'packages-core']);
});

test('the launcher prefers the project copy, then npx with the requested package, then the checkout', () => {
  const dir = project();
  assert.equal(detectLauncher(dir).kind, 'checkout');
  const cache = path.join(project(), '_npx', 'abc');
  const root = path.join(cache, 'node_modules', 'mcp-contract-rag');
  assert.deepEqual(detectLauncher(dir, root), { kind: 'npx', spec: `mcp-contract-rag@${version}` });
  put(cache, 'package.json', JSON.stringify({ _npx: { packages: ['github:owner/repo'] } }));
  assert.equal(detectLauncher(dir, root).spec, 'github:owner/repo');
  installLocally(dir);
  assert.deepEqual(detectLauncher(dir, root), { kind: 'local' });
});

test('a local install gets hooks without absolute paths, and uninstall finds them', () => {
  const dir = project();
  installLocally(dir);
  const { file } = installHooks({ projectDir: dir, shared: true });
  const text = readFileSync(file, 'utf8');
  assert.ok(!text.includes(dir) && !text.includes(repo));
  assert.equal(text.match(/\$CLAUDE_PROJECT_DIR/g)?.length, HOOKS.length);
  assert.equal(installHooks({ projectDir: dir, shared: true }).changed, false);
  installHooks({ projectDir: dir, shared: true, uninstall: true });
  assert.deepEqual(json(file), {});
});

test('switching from a checkout to a local install replaces the hooks', () => {
  const dir = project();
  installHooks({ projectDir: dir });
  installLocally(dir);
  const { file } = installHooks({ projectDir: dir });
  assert.equal(json(file).hooks.SessionStart.length, 1);
});

test('.mcp.json keeps other servers and a hand-written contract-rag entry', () => {
  const dir = project();
  const file = put(dir, '.mcp.json', JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  assert.equal(registerServer(dir, { kind: 'npx', spec: 'mcp-contract-rag@1.0.0' }), 'written');
  assert.equal(registerServer(dir, { kind: 'local' }), 'written');
  assert.equal(registerServer(dir, { kind: 'local' }), 'unchanged');
  assert.deepEqual(json(file).mcpServers, { other: { command: 'x' }, 'contract-rag': { command: 'npx', args: ['--no-install', 'contract-rag', 'serve'] } });
  put(dir, '.mcp.json', JSON.stringify({ mcpServers: { 'contract-rag': { type: 'http', url: 'http://localhost:4000/mcp' } } }));
  assert.equal(registerServer(dir, { kind: 'local' }), 'kept');
  assert.equal(registerServer(dir, { kind: 'checkout' }), 'skipped');
});

test('the package manager follows the lockfile', () => {
  const dir = project();
  assert.equal(addCommand(dir, 's')[0], 'npm');
  put(dir, 'yarn.lock');
  assert.deepEqual(addCommand(dir, 's'), ['yarn', 'add', '-D', 's']);
});

test('config set writes the ignored local file, keeps comments and undoes bad values', () => {
  const dir = project();
  const main = put(dir, 'contract-rag.yaml', '# team\ndatabase: { schema: team }\n');
  const local = setConfigValue(main, 'search.tier1Limit', '20');
  assert.equal(path.basename(local), 'contract-rag.local.yaml');
  assert.equal(loadConfig(main).search.tier1Limit, 20);
  assert.match(readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^contract-rag\.local\.yaml$/m);

  const before = readFileSync(local, 'utf8');
  assert.throws(() => setConfigValue(main, 'search.tier1Limit', 'many'), /tier1Limit/);
  assert.throws(() => setConfigValue(main, 'search.nope', '1'), /Unknown key/);
  assert.equal(readFileSync(local, 'utf8'), before);

  setConfigValue(main, 'triage.enabled', 'false', true);
  assert.match(readFileSync(main, 'utf8'), /^# team/);
});

test('registerPlugin adds a plugin once and keeps comments and other plugins', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'crag-register-'));
  const main = path.join(root, 'contract-rag.yaml');
  writeFileSync(main, '# team\nsearch: { tier1Limit: 5 } # keep\n');
  registerPlugin(main, path.join(root, 'rag-plugins', 'a.mjs'));
  registerPlugin(main, path.join(root, 'rag-plugins', 'b.mjs'));
  registerPlugin(main, path.join(root, 'rag-plugins', 'a.mjs'));
  const text = readFileSync(main, 'utf8');
  assert.match(text, /^# team/);
  assert.match(text, /# keep/);
  assert.deepEqual(text.match(/path: .*/g), ['path: ./rag-plugins/a.mjs', 'path: ./rag-plugins/b.mjs']);
  rmSync(root, { recursive: true, force: true });
});

test('config output hides passwords and keys', () => {
  assert.deepEqual(redact({ url: 'postgres://me:hunter2@db/x', apiKey: 'sk-1', maxTokens: 5, plain: 'a:b@c' }), {
    url: 'postgres://me:***@db/x', apiKey: '***', maxTokens: 5, plain: 'a:b@c',
  });
});

test('the npm package holds what the CLI needs and nothing private', () => {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const parsed = JSON.parse(out);
  const files: string[] = (Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0] as typeof parsed).files.map((f: { path: string }) => f.path);
  for (const f of ['database/schema.sql', 'docker-compose.yml', 'templates/skill/SKILL.md', 'templates/plugin/example.mjs', 'templates/plugin/summarize-errors.mjs', 'templates/plugin/unused-code.mjs', 'src/parser/python/extract.py', 'src/parser/dotnet/Extractor/Extractor.csproj']) {
    assert.ok(files.includes(f), `missing ${f}`);
  }
  assert.deepEqual(files.filter((f) => /(^|\/)(contract-rag.*\.yaml|_?\.mcp\.json|\.env.*|obj|bin|out|test|\.agents|\.claude)(\/|$)/.test(f)), []);
  assert.ok(existsSync(path.join(repo, 'LICENSE')) && files.includes('LICENSE'));
});
