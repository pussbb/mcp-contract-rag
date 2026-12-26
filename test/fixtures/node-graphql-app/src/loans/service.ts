import { and, count, eq, isNull } from 'drizzle-orm';
import { books, loans, type Db, type Loan } from '../db/index.js';
import { AppError } from '../errors.js';

export interface LoanRules {
  loanDays: number;
  maxOpenLoans: number;
}

/** The end of a loan that starts at `from`. */
export const dueDate = (from: Date, days: number): Date => new Date(from.getTime() + days * 86_400_000);

/** Lends one copy to a member. The book row is locked, so two requests cannot take the last copy. */
export async function borrowBook(db: Db, rules: LoanRules, memberId: number, bookId: number): Promise<Loan> {
  return db.transaction(async (tx) => {
    const [book] = await tx.select().from(books).where(eq(books.id, bookId)).for('update');
    if (!book) throw new AppError('NOT_FOUND', 'Book not found');
    const [lent] = await tx.select({ n: count() }).from(loans).where(and(eq(loans.bookId, bookId), isNull(loans.returnedAt)));
    if ((lent?.n ?? 0) >= book.copies) throw new AppError('NO_COPIES_LEFT', 'Every copy is lent');
    const [open] = await tx.select({ n: count() }).from(loans).where(and(eq(loans.memberId, memberId), isNull(loans.returnedAt)));
    if ((open?.n ?? 0) >= rules.maxOpenLoans) throw new AppError('LOAN_LIMIT', 'Return a book first');
    const [loan] = await tx.insert(loans).values({ bookId, memberId, dueAt: dueDate(new Date(), rules.loanDays) }).returning();
    return loan!;
  });
}

/** Closes the member's own open loan. */
export async function returnBook(db: Db, memberId: number, loanId: number): Promise<Loan> {
  const [loan] = await db
    .update(loans)
    .set({ returnedAt: new Date() })
    .where(and(eq(loans.id, loanId), eq(loans.memberId, memberId), isNull(loans.returnedAt)))
    .returning();
  if (!loan) throw new AppError('NOT_FOUND', 'No such open loan');
  return loan;
}

/** @deprecated Nothing calls this any more. Loans cannot be extended. */
export function extendLoan(loan: Loan, days: number): Loan {
  return { ...loan, dueAt: dueDate(loan.dueAt, days) };
}
