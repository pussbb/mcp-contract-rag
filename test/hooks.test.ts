import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, symlinkSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { formatContext, nudgeTerm } from '../src/hooks/handlers.js';
import { unseen } from '../src/hooks/seen.js';
import { ALLOW_RULES, installHooks, installSkill, skillStatus, distStatus } from '../src/hooks/install.js';
import type { Contract } from '../src/db/index.js';

const project = () => mkdtempSync(path.join(tmpdir(), 'crag-proj-'));
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

test('install adds the hooks, keeps other settings, and is idempotent', () => {
  const dir = project();
  mkdirSync(path.join(dir, '.claude'));
  const file = path.join(dir, '.claude', 'settings.local.json');
  writeFileSync(file, JSON.stringify({
    permissions: { allow: ['Bash(ls)'] },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] },
  }));

  assert.equal(installHooks({ projectDir: dir }).changed, true);
  const once = read(file);
  assert.deepEqual(once.permissions, { allow: ['Bash(ls)'] });
  assert.equal(once.hooks.PreToolUse.length, 2); // theirs + nudge (the server syncs itself)
  assert.equal(once.hooks.PreToolUse[0].hooks[0].command, 'echo mine');
  assert.equal(once.hooks.PreToolUse[1].matcher, 'Grep|Glob');
  assert.match(once.hooks.PreToolUse[1].hooks[0].command, / hook nudge$/);
  assert.match(once.hooks.SessionStart[0].hooks[0].command, / hook session$/);
  assert.match(once.hooks.PostToolUse[0].hooks[0].command, / hook usage$/);
  assert.match(once.hooks.UserPromptSubmit[0].hooks[0].command, / hook context$/);
  assert.equal(once.hooks.UserPromptSubmit[0].matcher, undefined);

  assert.equal(installHooks({ projectDir: dir }).changed, false);
  assert.deepEqual(read(file), once);
});

test('uninstall removes only our hooks', () => {
  const dir = project();
  const file = path.join(dir, '.claude', 'settings.local.json');
  mkdirSync(path.dirname(file));
  writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] } }));
  installHooks({ projectDir: dir });
  installHooks({ projectDir: dir, uninstall: true });
  assert.deepEqual(read(file), { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] } });
});

test('--shared writes settings.json and uninstall on a clean project creates nothing', () => {
  const dir = project();
  assert.equal(installHooks({ projectDir: dir, uninstall: true }).changed, false);
  assert.equal(existsSync(path.join(dir, '.claude')), false);
  const { file } = installHooks({ projectDir: dir, shared: true });
  assert.equal(path.basename(file), 'settings.json');
});

test('formatContext lists contracts compactly and respects the size cap', () => {
  const c = (name: string): Contract => ({
    id: 1, service: 'web', language: 'typescript', path: 'src/utils/money.ts', name, type: 'function',
    signature: 'function formatCurrency(value: number): string\nsecond line', description: 'Formats money.', usedBy: 3,
  });
  const text = formatContext([c('formatCurrency')], 1500);
  assert.match(text, /- formatCurrency \[function\] web:src\/utils\/money\.ts :: function formatCurrency\(value: number\): string \/\/ Formats money\./);
  assert.ok(!text.includes('second line'));
  const capped = formatContext(Array.from({ length: 50 }, (_, i) => c(`fn${i}`)), 400);
  assert.ok(capped.length <= 400);
  assert.match(capped, /ToolSearch `select:mcp__contract-rag__list_file_exports`/);
});

test('nudgeTerm extracts a symbol from Grep and a file name from Glob, nothing else', () => {
  assert.deepEqual(nudgeTerm('Grep', { pattern: 'useAuth' }), { kind: 'symbol', term: 'useAuth' });
  assert.deepEqual(nudgeTerm('Grep', { pattern: '\\bformatCurrency\\b' }), { kind: 'symbol', term: 'formatCurrency' });
  assert.equal(nudgeTerm('Grep', { pattern: 'foo.*bar' }), null);
  assert.equal(nudgeTerm('Grep', { pattern: 'ab' }), null);
  assert.deepEqual(nudgeTerm('Glob', { pattern: '**/useAuth*.ts' }), { kind: 'file', term: 'useAuth' });
  assert.deepEqual(nudgeTerm('Glob', { pattern: 'src/money.py' }), { kind: 'file', term: 'money' });
  assert.equal(nudgeTerm('Glob', { pattern: '**/*.ts' }), null);
  assert.equal(nudgeTerm('Read', { pattern: 'useAuth' }), null);
});

test('--allow-tools adds the permission rule once, keeps other rules, and uninstall removes only it', () => {
  const dir = project();
  const file = path.join(dir, '.claude', 'settings.local.json');
  mkdirSync(path.dirname(file));
  writeFileSync(file, JSON.stringify({ permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm:*)'] } }));

  installHooks({ projectDir: dir, allowTools: true });
  installHooks({ projectDir: dir, allowTools: true });
  assert.deepEqual(read(file).permissions, { allow: ['Bash(ls)', ...ALLOW_RULES], deny: ['Bash(rm:*)'] });

  installHooks({ projectDir: dir }); // plain re-install leaves the user's permissions alone
  assert.deepEqual(read(file).permissions.allow, ['Bash(ls)', ...ALLOW_RULES]);

  installHooks({ projectDir: dir, uninstall: true });
  assert.deepEqual(read(file), { permissions: { allow: ['Bash(ls)'], deny: ['Bash(rm:*)'] } });
});

test('--allow-tools replaces the old whole-server rule, which would also allow plugin tools', () => {
  const dir = project();
  const file = path.join(dir, '.claude', 'settings.local.json');
  mkdirSync(path.dirname(file));
  writeFileSync(file, JSON.stringify({ permissions: { allow: ['mcp__contract-rag'] } }));
  installHooks({ projectDir: dir, allowTools: true });
  assert.deepEqual(read(file).permissions.allow, ALLOW_RULES);
  assert.ok(!ALLOW_RULES.some((r) => r === 'mcp__contract-rag' || r.endsWith('run_check')));
});

test('--allow-tools on an empty project, then uninstall, leaves no permissions behind', () => {
  const dir = project();
  const file = path.join(dir, '.claude', 'settings.local.json');
  installHooks({ projectDir: dir, allowTools: true });
  assert.deepEqual(read(file).permissions, { allow: ALLOW_RULES });
  installHooks({ projectDir: dir, uninstall: true });
  assert.deepEqual(read(file), {});
});

test('re-installing removes the old PreToolUse sync hook but keeps the user\'s own', () => {
  const dir = project();
  const file = path.join(dir, '.claude', 'settings.local.json');
  installHooks({ projectDir: dir });
  const old = read(file);
  old.hooks.PreToolUse.push({ matcher: 'mcp__contract-rag__.*', hooks: [{ type: 'command', command: `${old.hooks.PreToolUse[0].hooks[0].command.replace(/ hook \w+$/, '')} hook sync` }] });
  writeFileSync(file, JSON.stringify(old));
  installHooks({ projectDir: dir });
  assert.deepEqual(read(file).hooks.PreToolUse.map((g: { matcher: string }) => g.matcher), ['Grep|Glob']);
});

test('hook commands use the compiled build only when it is fresh', () => {
  const dir = project();
  installHooks({ projectDir: dir });
  const cmd: string = read(path.join(dir, '.claude', 'settings.local.json')).hooks.UserPromptSubmit[0].hooks[0].command;
  assert.equal(cmd.startsWith('node '), distStatus() === 'fresh');
});

test('unseen reports each key once per session and everything without a session id', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'crag-seen-'));
  assert.deepEqual(unseen('s1', ['a', 'b'], dir), ['a', 'b']);
  assert.deepEqual(unseen('s1', ['b', 'c'], dir), ['c']);
  assert.deepEqual(unseen('s1', ['a', 'c'], dir), []);
  assert.deepEqual(unseen('s2', ['a'], dir), ['a']); // another session starts fresh
  assert.deepEqual(unseen(undefined, ['a'], dir), ['a']);
  assert.deepEqual(unseen(undefined, ['a'], dir), ['a']);
});

test('unseen creates a private directory and never writes through a symlink', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'crag-seen-'));
  const dir = path.join(base, 'hints');
  assert.deepEqual(unseen('s1', ['a'], dir), ['a']);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(dir, 's1.json')).mode & 0o777, 0o600);

  const victim = path.join(base, 'victim.txt');
  writeFileSync(victim, 'keep');
  symlinkSync(victim, path.join(dir, 's2.json'));
  assert.deepEqual(unseen('s2', ['a'], dir), ['a']); // falls back to "show everything"
  assert.equal(readFileSync(victim, 'utf8'), 'keep');

  const linked = path.join(base, 'linked');
  symlinkSync(base, linked);
  assert.deepEqual(unseen('s3', ['a'], linked), ['a']);
  assert.equal(existsSync(path.join(base, 's3.json')), false);
});

test('skillStatus is missing, then current after install-skill, then stale when the file differs', () => {
  const dir = project();
  assert.equal(skillStatus(dir), 'missing');
  installSkill(dir);
  assert.equal(skillStatus(dir), 'current');
  writeFileSync(path.join(dir, '.claude', 'skills', 'contract-rag', 'SKILL.md'), 'edited');
  assert.equal(skillStatus(dir), 'stale');
  assert.equal(installSkill(dir).changed, true);
  assert.equal(skillStatus(dir), 'current');
});
