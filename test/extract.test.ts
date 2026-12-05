import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeSource } from '../src/parser/extract.js';

test('extracts functions, hooks, components, types and cleans JSDoc', () => {
  const code = `
import { x } from './x';
export * from './barrel';
/**
 * Formats a number as money. {@link Intl}
 * @deprecated
 */
export function formatCurrency(value: number, loc?: string): string { return ''; }
export const useAuth = (id: string): User => ({} as User);
export const Button = ({ label }: Props) => <button>{label}</button>;
export interface User { id: string }
export type Id = string;
const hidden = 1;
export { hidden as visible };
export default function Page() { return null; }
`;
  const { exports, imports } = analyzeSource(code, 'src/a.tsx');
  const by = Object.fromEntries(exports.map((e) => [e.name, e]));
  assert.deepEqual(imports, ['./x', './barrel']);
  assert.equal(by.formatCurrency!.signature, 'function formatCurrency(value: number, loc?: string): string');
  assert.equal(by.formatCurrency!.description, '[deprecated] Formats a number as money. Intl');
  assert.equal(by.useAuth!.type, 'hook');
  assert.equal(by.Button!.type, 'component');
  assert.equal(by.User!.type, 'interface');
  assert.equal(by.Id!.type, 'type');
  assert.equal(by.visible!.type, 'const');
  assert.equal(by.Page!.type, 'component');
});

test('abstract classes keep inheritance and abstract members', () => {
  const code = `export abstract class Repo extends Base {
  abstract find(id: string): Promise<Item>;
  save(item: Item): void {}
  private secret = 1;
}`;
  const [cls] = analyzeSource(code, 'src/repo.ts').exports;
  assert.equal(cls!.type, 'abstract_class');
  assert.match(cls!.signature, /^abstract class Repo extends Base \{/);
  assert.match(cls!.signature, /abstract find\(id: string\): Promise<Item>/);
  assert.doesNotMatch(cls!.signature, /secret/);
});

test('field usage: counts fields read off imported hook results', () => {
  const code = `
import { useAuth } from '../hooks/useAuth';
import other, { helper as h } from './other';
export const A = () => {
  const { user, isViewer: v } = useAuth();
  const auth = useAuth();
  const again = auth.user;
  const x = auth?.isCompanyAdmin;
  const { isViewer } = auth;
  const r = other();
  return r.value + h().n;
};`;
  const { fieldUsage } = analyzeSource(code, 'src/a.tsx');
  const auth = fieldUsage!.find((f) => f.entityName === 'useAuth')!;
  assert.equal(auth.source, '../hooks/useAuth');
  assert.deepEqual(
    Object.fromEntries(auth.fields.map((f) => [f.name, f.count])),
    { user: 2, isViewer: 2, isCompanyAdmin: 1 },
  );
  const def = fieldUsage!.find((f) => f.entityName === 'default')!;
  assert.deepEqual(def.fields, [{ name: 'value', count: 1 }]);
});

test('.mts and .cts files parse as TypeScript', () => {
  const code = 'export function f(a: number): string { return ""; }\n';
  assert.equal(analyzeSource(code, 'a.mts').exports[0]!.name, 'f');
  assert.equal(analyzeSource('export const g = <T,>(a: T): T => a;\n', 'a.cts').exports[0]!.name, 'g');
});

test('namespaces get a real signature', () => {
  const [ns] = analyzeSource('export namespace Api { export const a = 1; }\n', 'a.ts').exports;
  assert.equal(ns!.signature, 'namespace Api');
});

test('destructured exports produce one contract per bound name', () => {
  const code = 'export const { a, b: c, ...rest } = obj;\nexport const [d, , e = 1] = arr;\nconst { f } = obj;\nexport { f };\n';
  assert.deepEqual(analyzeSource(code, 'a.ts').exports.map((x) => x.name), ['a', 'c', 'rest', 'd', 'e', 'f']);
});

test('export { x as default } and export = mark the default export under the local name', () => {
  const named = analyzeSource('function foo() {}\nexport { foo as default };\n', 'a.ts');
  assert.deepEqual(named.exports.map((e) => e.name), ['foo']);
  assert.equal(named.defaultExport, 'foo');
  const assignment = analyzeSource('function bar() {}\nexport = bar;\n', 'a.ts');
  assert.deepEqual(assignment.exports.map((e) => e.name), ['bar']);
  assert.equal(assignment.defaultExport, 'bar');
});

test('class property initializers stay out of the contract', () => {
  const code = 'export class C { handler = () => { const secret = "body"; return secret; }; static x: number = 5; m() {} }\n';
  const [cls] = analyzeSource(code, 'a.ts').exports;
  assert.equal(cls!.signature, 'class C {\n  handler\n  static x: number\n  m()\n}');
});

test('JSDoc tag bodies stay out of the summary, and a line comment does not hide the doc', () => {
  const tags = '/**\n * Summary.\n * @example\n * const leaked = call();\n * @param a first\n *   continued\n * @deprecated\n */\nexport function f(a) {}\n';
  assert.equal(analyzeSource(tags, 'a.ts').exports[0]!.description, '[deprecated] Summary.');
  const lineAfter = '/** Doc. */\n// eslint-disable-next-line\nexport function f() {}\n';
  assert.equal(analyzeSource(lineAfter, 'a.ts').exports[0]!.description, 'Doc.');
});

test('dynamic imports, require, import= and import types count as imports', () => {
  const code = `import './static';
const L = lazy(() => import('./Page'));
const r = require('./cjs');
import e = require('./eq');
export type T = import('./types').X;
const again = import('./static');
const computed = import(name);
`;
  assert.deepEqual(analyzeSource(code, 'a.ts').imports, ['./static', './Page', './cjs', './eq', './types']);
});

test('field usage: direct member access on an import and satisfies are counted', () => {
  const code = 'import cfg from "./cfg";\nimport { useA } from "./a";\nexport const p = cfg.port;\nconst { x } = useA() satisfies Y;\n';
  const { fieldUsage } = analyzeSource(code, 'a.ts');
  assert.deepEqual(fieldUsage!.find((f) => f.entityName === 'default')!.fields, [{ name: 'port', count: 1 }]);
  assert.deepEqual(fieldUsage!.find((f) => f.entityName === 'useA')!.fields, [{ name: 'x', count: 1 }]);
});
