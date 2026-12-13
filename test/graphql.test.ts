import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findEmbeddedGraphql, isGraphqlFile, parseGraphqlText } from '../src/parser/graphql.js';
import { isRelevantChange } from '../src/parser/watch.js';

describe('graphql extraction', () => {
  it('reads schema types, fields with arguments, enum values and descriptions', () => {
    const rows = parseGraphqlText('"A market"\ntype Market {\n  id: ID!\n  bets(limit: Int = 5): [Bet!]!\n}\nenum Status { OPEN CLOSED }\n')!;
    assert.deepEqual(rows.map((r) => [r.kind, r.parent, r.name, r.type, r.line]), [
      ['type', '', 'Market', 'object', 2],
      ['field', 'Market', 'id', 'ID!', 3],
      ['field', 'Market', 'bets', '(limit: Int = 5): [Bet!]!', 4],
      ['type', '', 'Status', 'enum', 6],
      ['enum_value', 'Status', 'OPEN', '', 6],
      ['enum_value', 'Status', 'CLOSED', '', 6],
    ]);
    assert.equal(rows[0]!.description, 'A market');
  });

  it('reads operation variables and selections with their field path, and fragments by type', () => {
    const rows = parseGraphqlText('query Q($id: ID!) { market(id: $id) { title ...F ... on Market { slug } } }\nfragment F on Market { owner { name } }')!;
    assert.deepEqual(rows.map((r) => [r.kind, r.parent, r.name, r.op]), [
      ['variable', '', 'id', 'Q'],
      ['selection', '', 'market', 'Q'],
      ['selection', 'market', 'title', 'Q'],
      ['selection', 'market', 'slug', 'Q'],
      ['selection', 'Market', 'owner', 'F'],
      ['selection', 'Market.owner', 'name', 'F'],
    ]);
  });

  it('finds embedded templates with file line numbers and drops ${} fragments', () => {
    const src = "const a = 1;\nexport const Q = graphql(`\n  query A {\n    thing\n  }\n  ${Frag}\n`);\nconst B = gql`{ other }`;\n";
    const rows = findEmbeddedGraphql(src, 'typescript');
    assert.deepEqual(rows.map((r) => [r.name, r.line]), [['thing', 4], ['other', 8]]);
    assert.deepEqual(findEmbeddedGraphql('q = gql("""\nquery P { py }\n""")', 'python').map((r) => [r.name, r.line]), [['py', 2]]);
  });

  it('skips invalid documents and generated folders', () => {
    assert.equal(parseGraphqlText('query {'), null);
    assert.deepEqual(findEmbeddedGraphql('graphql(`query {`)', 'typescript'), []);
    assert.ok(isGraphqlFile('backend/schema.graphql'));
    assert.ok(!isGraphqlFile('src/generated/schema.graphql'));
    assert.ok(isRelevantChange('schema.graphql', []));
  });
});
