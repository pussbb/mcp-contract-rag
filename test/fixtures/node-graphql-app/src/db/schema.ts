import { sql } from 'drizzle-orm';
import { index, integer, pgEnum, pgTable, text, timestamp, varchar } from 'drizzle-orm/pg-core';

export const memberRole = pgEnum('member_role', ['reader', 'librarian']);

/** People who may borrow. `token` is the bearer token of the demo sign-in. */
export const members = pgTable('members', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  displayName: varchar('display_name', { length: 100 }).notNull(),
  role: memberRole('role').notNull().default('reader'),
  token: text('token').unique(),
});

/** Titles with the number of copies the library owns. */
export const books = pgTable('books', {
  id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
  isbn: varchar('isbn', { length: 13 }).notNull().unique(),
  title: text('title').notNull(),
  copies: integer('copies').notNull().default(1),
});

/** One borrowed copy; open while `returnedAt` is null. */
export const loans = pgTable(
  'loans',
  {
    id: integer('id').primaryKey().generatedAlwaysAsIdentity(),
    bookId: integer('book_id').notNull().references(() => books.id),
    memberId: integer('member_id').notNull().references(() => members.id),
    dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
    returnedAt: timestamp('returned_at', { withTimezone: true }),
  },
  (t) => [index('loans_open_idx').on(t.bookId).where(sql`${t.returnedAt} is null`)],
);

export type Member = typeof members.$inferSelect;
export type Book = typeof books.$inferSelect;
export type Loan = typeof loans.$inferSelect;
