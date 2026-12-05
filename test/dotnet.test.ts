import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { config } from '../src/config.js';
import { analyzeDotnet, packageForNamespace, resolveDotnetEdges } from '../src/parser/dotnet.js';
import type { Analysis } from '../src/parser/extract.js';

const file = (ns: string, names: string[], imports: string[], references: string[]): Analysis => ({
  exports: names.map((name) => ({ name, type: 'class', signature: '', description: null, namespace: ns })),
  imports,
  references,
});

test('edges follow referenced types visible through using or namespace', () => {
  const edges = resolveDotnetEdges(new Map([
    ['A.cs', file('App.Services', ['Svc'], ['App.Helpers'], ['Money', 'Other', 'Svc'])],
    ['B.cs', file('App.Helpers', ['Money'], [], [])],
    ['C.cs', file('Elsewhere', ['Other'], [], [])], // not imported, not a parent namespace
    ['D.cs', file('App', ['Root'], [], [])],
    ['E.cs', file('App.Services.Deep', ['Deep'], [], ['Root'])], // parent namespace App is visible
  ]));
  assert.deepEqual([...edges.get('A.cs')!], ['B.cs']);
  assert.deepEqual([...edges.get('E.cs')!], ['D.cs']);
});

test('namespace maps to the longest matching NuGet package', () => {
  const pkgs = ['Microsoft.EntityFrameworkCore', 'Microsoft.EntityFrameworkCore.Relational', 'Newtonsoft.Json'];
  assert.equal(packageForNamespace('Microsoft.EntityFrameworkCore.Relational.Query', pkgs), 'Microsoft.EntityFrameworkCore.Relational');
  assert.equal(packageForNamespace('newtonsoft.json.Linq', pkgs), 'Newtonsoft.Json');
  assert.equal(packageForNamespace('System.Linq', pkgs), null);
});

test('the global namespace is visible even to a file that declares no types', () => {
  const edges = resolveDotnetEdges(new Map([
    ['Program.cs', file('', [], [], ['Thing'])],
    ['Thing.cs', file('', ['Thing'], [], [])],
  ]));
  assert.deepEqual([...edges.get('Program.cs')!], ['Thing.cs']);
});

test('a global using makes a namespace visible to every file', () => {
  const edges = resolveDotnetEdges(new Map([
    ['GlobalUsings.cs', { ...file('', [], ['App.Domain'], []), globalImports: ['App.Domain'] }],
    ['Use.cs', file('App.Web', ['Use'], [], ['Order'])],
    ['Order.cs', file('App.Domain', ['Order'], [], [])],
  ]));
  assert.deepEqual([...edges.get('Use.cs')!], ['Order.cs']);
});

const dotnetSkip = spawnSync(config.languages.csharp.command, ['--version']).status === 0 ? false : 'dotnet not available';

test('Roslyn extractor: visibility, extension methods, global usings, broken source', { skip: dotnetSkip, timeout: 300_000 }, async () => {
  const out = await analyzeDotnet({
    'Ext.cs': 'public static class Ext { public static int Twice(this int v) => v * 2; class Hidden {} public class Shown {} }\n',
    'Glob.cs': 'global using App.Domain;\nusing App.Other;\n',
    'Broken.cs': 'public class {{{\n',
  }, () => {});
  const ext = out.get('Ext.cs')!;
  assert.deepEqual(ext.exports.map((e) => e.name), ['Ext', 'Shown']);
  assert.match(ext.exports[0]!.signature, /Twice\(this int v\) \/\/ extension method/);
  assert.deepEqual(out.get('Glob.cs')!.globalImports, ['App.Domain']);
  assert.deepEqual(out.get('Broken.cs')!.exports, []);
});
