import { desc, eq } from 'drizzle-orm';
import { books, loans, type Loan } from '../../db/index.js';
import { borrowBook, returnBook } from '../../loans/service.js';
import { builder } from '../builder.js';
import { requireMember } from '../context.js';
import { BookRef } from './book.js';

export const LoanRef = builder.objectRef<Loan>('Loan');

LoanRef.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    dueAt: t.expose('dueAt', { type: 'DateTime' }),
    returnedAt: t.expose('returnedAt', { type: 'DateTime', nullable: true, description: 'Null while the book is lent.' }),
    book: t.field({
      type: BookRef,
      resolve: async (loan, _args, { db }) => (await db.select().from(books).where(eq(books.id, loan.bookId)))[0]!,
    }),
  }),
});

builder.queryField('myLoans', (t) =>
  t.field({
    type: [LoanRef],
    resolve: (_root, _args, ctx) => ctx.db.select().from(loans).where(eq(loans.memberId, requireMember(ctx).id)).orderBy(desc(loans.id)),
  }),
);

builder.mutationFields((t) => ({
  borrowBook: t.field({
    type: LoanRef,
    description: 'Borrows a copy for the signed-in member. Fails with NO_COPIES_LEFT or LOAN_LIMIT.',
    args: { bookId: t.arg.id({ required: true }) },
    resolve: (_root, { bookId }, ctx) => borrowBook(ctx.db, ctx.rules, requireMember(ctx).id, Number(bookId)),
  }),
  returnBook: t.field({
    type: LoanRef,
    args: { loanId: t.arg.id({ required: true }) },
    resolve: (_root, { loanId }, ctx) => returnBook(ctx.db, requireMember(ctx).id, Number(loanId)),
  }),
}));
