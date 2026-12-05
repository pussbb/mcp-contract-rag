import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { config } from '../src/config.js';
import { runExtractor, type ExtractorResult } from '../src/parser/external.js';

const EXTRACTOR = fileURLToPath(new URL('../src/parser/python/extract.py', import.meta.url));
const skip = spawnSync(config.languages.python.command, ['--version']).status === 0 ? false : 'python not available';

const extract = (files: Record<string, string>): Promise<Record<string, ExtractorResult>> =>
  runExtractor(config.languages.python.command, [EXTRACTOR], files);
const one = async (source: string): Promise<ExtractorResult> => (await extract({ 'a.py': source }))['a.py']!;
const names = (r: ExtractorResult): string[] => r.exports.map((e) => e.name);

test('ordinary module-level assignments do not crash the extractor', { skip }, async () => {
  const r = await one('logger = 1\na, b = 1, 2\nobj.attr = 3\nobj.typed: int = 4\nLIMIT = 5\ndef f(): pass\n');
  assert.deepEqual(names(r), ['LIMIT', 'f']);
});

test('one unparsable file only fails that file', { skip }, async () => {
  const out = await extract({ 'bad.py': 'def (:\n', 'good.py': 'def ok(): pass\n' });
  assert.match(out['bad.py']!.error!, /SyntaxError/);
  assert.deepEqual(names(out['good.py']!), ['ok']);
});

test('signatures keep every parameter kind and default', { skip }, async () => {
  const r = await one("def f(a, /, b: int = 1, *, c: str = 'x', **kw) -> None: pass\n");
  assert.equal(r.exports[0]!.signature, "def f(a, /, b: int=1, *, c: str='x', **kw) -> None: ...");
});

test('PEP 695 type aliases are exported', { skip }, async () => {
  const r = await one('type Id = int\n');
  assert.deepEqual(r.exports.map((e) => [e.name, e.type, e.signature]), [['Id', 'type', 'type Id = int']]);
});

test('a class with metaclass=ABCMeta is abstract and keeps its metaclass', { skip }, async () => {
  const [cls] = (await one('from abc import ABCMeta\nclass A(metaclass=ABCMeta): pass\n')).exports;
  assert.equal(cls!.type, 'abstract_class');
  assert.match(cls!.signature, /^abstract class A\(metaclass=ABCMeta\):/);
});

test('__all__ is honored when annotated or extended', { skip }, async () => {
  assert.deepEqual(names(await one("__all__: list[str] = ['a']\ndef a(): pass\ndef b(): pass\n")), ['a']);
  assert.deepEqual(names(await one("__all__ = ['a']\n__all__ += ['b']\ndef a(): pass\ndef b(): pass\ndef c(): pass\n")), ['a', 'b']);
});

test('from-imports list the package and each name that may be a submodule', { skip }, async () => {
  const r = await one('from app.utils import money, helper as h\nfrom . import sib\nfrom .pkg import thing\nfrom x import *\nfrom os import path\n');
  assert.deepEqual(r.imports, ['app.utils', 'app.utils.money', 'app.utils.helper', '.', '.sib', '.pkg', '.pkg.thing', 'x']);
});
