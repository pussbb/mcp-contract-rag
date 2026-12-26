import { and, eq, isNull, lt } from 'drizzle-orm';
import { books, loans, members, type Db } from '../db/index.js';
import type { Mailer } from '../mail/mailer.js';

/** Reminds every member with a loan past its due date; returns the number of mails. */
export async function remindOverdue(db: Db, mailer: Mailer, now = new Date()): Promise<number> {
  const rows = await db
    .select({ email: members.email, title: books.title })
    .from(loans)
    .innerJoin(members, eq(members.id, loans.memberId))
    .innerJoin(books, eq(books.id, loans.bookId))
    .where(and(isNull(loans.returnedAt), lt(loans.dueAt, now)));
  await mailer.sendAll(rows.map((r) => ({ to: r.email, subject: 'Overdue', text: `Please return "${r.title}".` })));
  return rows.length;
}
