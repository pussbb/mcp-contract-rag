import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { books, loans, members, type Db } from '../src/db/index.js';
import * as tables from '../src/db/schema.js';
import { remindOverdue } from '../src/jobs/overdue.js';
import { MemoryMailer } from '../src/mail/mailer.js';

let db: Db;
let app: Awaited<ReturnType<typeof buildApp>>;

beforeAll(async () => {
  const lite = new PGlite();
  await lite.exec(readFileSync('drizzle/0000_init.sql', 'utf8'));
  db = drizzle(lite, { schema: tables });
  await db.insert(members).values([
    { email: 'ada@example.com', displayName: 'Ada', role: 'librarian', token: 'ada' },
    { email: 'bob@example.com', displayName: 'Bob', token: 'bob' },
  ]);
  app = await buildApp(loadConfig({ NODE_ENV: 'test', DATABASE_URL: 'unused' }), db);
});

async function gql(query: string, token?: string) {
  const res = await app.inject({ method: 'POST', url: '/graphql', payload: { query }, headers: token ? { authorization: `Bearer ${token}` } : {} });
  return res.json();
}

describe('library API', () => {
  it('lends a book until no copy is left', async () => {
    const add = 'mutation { addBook(input: { isbn: "9780000000001", title: "Tides" }) { id availableCopies } }';
    expect((await gql(add)).errors[0].extensions.code).toBe('UNAUTHENTICATED');
    expect((await gql(add, 'bob')).errors[0].extensions.code).toBe('FORBIDDEN');
    expect((await gql(add, 'ada')).data.addBook).toEqual({ id: '1', availableCopies: 1 });

    const borrow = 'mutation { borrowBook(bookId: 1) { id returnedAt book { title availableCopies } } }';
    expect((await gql(borrow, 'bob')).data.borrowBook).toEqual({ id: '1', returnedAt: null, book: { title: 'Tides', availableCopies: 0 } });
    expect((await gql(borrow, 'ada')).errors[0].extensions.code).toBe('NO_COPIES_LEFT');
    expect((await gql('{ me { displayName role } myLoans { id } }', 'bob')).data).toEqual({ me: { displayName: 'Bob', role: 'reader' }, myLoans: [{ id: '1' }] });
    expect((await gql('{ books(search: "tid") { title } }')).data.books).toEqual([{ title: 'Tides' }]);
  });

  it('reminds members of overdue loans', async () => {
    const mailer = new MemoryMailer();
    expect(await remindOverdue(db, mailer, new Date(Date.now() + 30 * 86_400_000))).toBe(1);
    expect(mailer.sent[0]?.to).toBe('bob@example.com');
    expect([(await db.select().from(books)).length, (await db.select().from(loans)).length]).toEqual([1, 1]);
  });

  it('answers health checks', async () => {
    expect((await app.inject('/health/ready')).json()).toEqual({ status: 'ok' });
  });
});
