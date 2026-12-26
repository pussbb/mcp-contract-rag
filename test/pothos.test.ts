import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseGraphqlText } from '../src/parser/graphql.js';
import { findPothos } from '../src/parser/pothos.js';

const find = (src: string) => findPothos(src, 'a.ts').map((r) => [r.kind, r.parent || (r.op && r.type ? `${r.type}#${r.op}` : ''), r.name, r.line]);
const resolvers = (src: string) => find(src).filter((r) => r[0] === 'resolver').map((r) => `${r[1]}.${r[2]}:${r[3]}`);

describe('Pothos schemas', () => {
  it('links every field and type of the demo project to its code', () => {
    const root = fileURLToPath(new URL('./fixtures/node-graphql-app', import.meta.url));
    const files = (readdirSync(path.join(root, 'src'), { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
    const rows = files.flatMap((f) => {
      const text = readFileSync(path.join(root, 'src', f), 'utf8');
      const found = findPothos(text, f);
      for (const r of found) assert.ok(text.split('\n')[r.line - 1]!.includes(r.name), `${f}:${r.line} ${r.name}`);
      return found;
    });
    const schema = parseGraphqlText(readFileSync(path.join(root, 'schema.graphql'), 'utf8'))!;
    assert.deepEqual(rows.filter((r) => r.kind === 'resolver').map((r) => `${r.parent}.${r.name}`).sort(), schema.filter((r) => r.kind === 'field').map((r) => `${r.parent}.${r.name}`).sort());
    assert.deepEqual(rows.filter((r) => r.kind === 'code_type').map((r) => r.name).sort(), schema.filter((r) => r.kind === 'type' && !['Query', 'Mutation'].includes(r.name)).map((r) => r.name).sort());
  });

  it('reads refs, chained and separate implement(), and the constant that holds them', () => {
    const rows = findPothos("const Run = builder\n  .objectRef<Row>('ReconciliationRun')\n  .implement({ fields: (t) => ({ id: t.exposeID('id') }) });\nconst B = builder.objectRef<Row>('B');\nB.implement({\n  fields: (t) => {\n    return {\n      x: t.int({}),\n    };\n  },\n});", 'a.ts');
    assert.deepEqual(rows.filter((r) => r.kind === 'code_type').map((r) => [r.name, r.op, r.type]), [['ReconciliationRun', 'Run', 'object'], ['B', 'B', 'object']]);
    assert.deepEqual(rows.filter((r) => r.kind === 'resolver').map((r) => [r.parent, r.name, r.line]), [['ReconciliationRun', 'id', 3], ['B', 'x', 8]]);
  });

  it('keeps the module and exported name of an imported type', () => {
    assert.deepEqual(resolvers("import { Run as R } from './run.js';\nimport * as types from './types.js';\nbuilder.objectFields(R, (t) => ({ a: t.int({}) }));\nbuilder.objectField(types.Book, 'b', (t) => t.int({}));"), ['./run.js#Run.a:3', './types.js#Book.b:4']);
  });

  it('reads root fields, classes with a name option, spreads and enums', () => {
    assert.deepEqual(resolvers("const common = (t) => ({ id: t.id({}) });\nbuilder.queryType({ fields: (t) => ({ ping: t.string({}) }) });\nbuilder.mutationFields((t) => ({ go: t.int({}), 'stop': t.int({}) }));\nbuilder.objectType(BookClass, { name: 'Book', fields: (t) => ({ ...common(t), title: t.exposeString('title') }) });"), [
      'Query.ping:2', 'Mutation.go:3', 'Mutation.stop:3', 'Book.id:1', 'Book.title:4',
    ]);
    assert.deepEqual(find("builder.enumType(Color, { name: 'Colour' });"), [['code_type', '', 'Colour', 1]]);
  });

  it('expands fields registered in a loop over a literal table', () => {
    const src = "const TABLE = [\n  ['approve', approve],\n  ['reject', reject],\n] as const;\nfor (const [name, run] of TABLE) builder.mutationField(name, (t) => t.int({ resolve: run }));\nfor (const name of ['a']) builder.queryField(name, (t) => t.int({}));\nfor (const { key } of [{ key: 'k' }]) builder.queryField(key, (t) => t.int({}));\nfor (const name of load()) builder.queryField(name, (t) => t.int({}));";
    assert.deepEqual(resolvers(src), ['Mutation.approve:2', 'Mutation.reject:3', 'Query.a:6', 'Query.k:7']);
  });

  it('ignores other builders and code that does not parse', () => {
    assert.deepEqual(find("queryBuilder.where('x'); z.implement((a) => a); const q = knex.queryField('x');"), []);
    assert.deepEqual(find('builder.queryField(('), []);
  });
});
