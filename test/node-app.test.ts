import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeSource } from '../src/parser/extract.js';
import { parseGraphqlText } from '../src/parser/graphql.js';
import { createResolver } from '../src/parser/resolve.js';

// A Fastify + Mercurius + Pothos + drizzle + zod project. It is a working app: `npm install && npm test` in a copy of the
// folder runs it against an in-process PostgreSQL, `npm run schema:print` writes its schema.graphql.
const ROOT = fileURLToPath(new URL('./fixtures/node-graphql-app', import.meta.url));
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8');
const files = (readdirSync(path.join(ROOT, 'src'), { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => `src/${f.split(path.sep).join('/')}`);
const analyses = new Map(files.map((f) => [f, analyzeSource(read(f), f)]));
const resolve = createResolver(ROOT, new Set(files));
const exported = (file: string) => analyses.get(file)!.exports.map((e) => [e.name, e.type]);
const find = (file: string, name: string) => analyses.get(file)!.exports.find((e) => e.name === name)!;

describe('Node.js GraphQL demo project', () => {
  it('resolves every relative `.js` import to its source file', () => {
    const broken = [...analyses].flatMap(([file, a]) => a.imports.filter((i) => i.startsWith('.') && !resolve(file, i)).map((i) => `${file}: ${i}`));
    assert.deepEqual(broken, []);
  });

  it('follows side-effect and dynamic imports', () => {
    const imports = (file: string) => analyses.get(file)!.imports.map((i) => resolve(file, i)).filter(Boolean);
    assert.deepEqual(imports('src/graphql/schema.ts'), ['src/graphql/builder.ts', 'src/graphql/types/book.ts', 'src/graphql/types/loan.ts', 'src/graphql/types/member.ts']);
    assert.ok(imports('src/server.ts').includes('src/jobs/overdue.ts'));
    assert.deepEqual(imports('src/db/index.ts'), ['src/db/client.ts', 'src/db/schema.ts']);
  });

  it('extracts tables, services, classes and Pothos types as contracts', () => {
    assert.deepEqual(exported('src/db/schema.ts'), [
      ['memberRole', 'const'], ['members', 'const'], ['books', 'const'], ['loans', 'const'], ['Member', 'type'], ['Book', 'type'], ['Loan', 'type'],
    ]);
    assert.match(find('src/db/schema.ts', 'loans').description!, /open while/);
    assert.deepEqual(exported('src/mail/mailer.ts'), [['Mail', 'interface'], ['Mailer', 'abstract_class'], ['MemoryMailer', 'class']]);
    assert.deepEqual(exported('src/graphql/types/loan.ts'), [['LoanRef', 'const']]);
    assert.match(find('src/loans/service.ts', 'extendLoan').description!, /^\[deprecated\]/);
    assert.doesNotMatch(find('src/loans/service.ts', 'borrowBook').signature, /transaction/);
  });

  it('reads the printed schema', () => {
    const rows = parseGraphqlText(read('schema.graphql'))!;
    const fields = (parent: string) => rows.filter((r) => r.kind === 'field' && r.parent === parent).map((r) => `${r.name}${r.type.startsWith('(') ? '' : ': '}${r.type}`);
    assert.deepEqual(fields('Mutation'), ['addBook(input: AddBookInput!): Book!', 'borrowBook(bookId: ID!): Loan!', 'returnBook(loanId: ID!): Loan!']);
    assert.deepEqual(rows.filter((r) => r.kind === 'enum_value').map((r) => r.name), ['librarian', 'reader']);
  });
});
