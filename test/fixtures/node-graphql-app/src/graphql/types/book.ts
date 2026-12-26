import { and, asc, count, eq, ilike, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { books, loans, type Book } from '../../db/index.js';
import { AppError } from '../../errors.js';
import { builder } from '../builder.js';
import { requireLibrarian } from '../context.js';
import { parsePage } from '../pagination.js';

export const BookRef = builder.objectRef<Book>('Book');

BookRef.implement({
  description: 'A title in the catalogue.',
  fields: (t) => ({
    id: t.exposeID('id'),
    isbn: t.exposeString('isbn'),
    title: t.exposeString('title'),
    copies: t.exposeInt('copies', { description: 'Copies the library owns.' }),
    availableCopies: t.int({
      description: 'Copies that are not lent right now.',
      resolve: async (book, _args, { db }) => {
        const [lent] = await db.select({ n: count() }).from(loans).where(and(eq(loans.bookId, book.id), isNull(loans.returnedAt)));
        return book.copies - (lent?.n ?? 0);
      },
    }),
  }),
});

const AddBookInput = builder.inputType('AddBookInput', {
  fields: (t) => ({
    isbn: t.string({ required: true, description: '13 digits, no dashes.' }),
    title: t.string({ required: true }),
    copies: t.int({ defaultValue: 1 }),
  }),
});

const addBookSchema = z.object({
  isbn: z.string().regex(/^\d{13}$/, 'must have 13 digits'),
  title: z.string().trim().min(1).max(300),
  copies: z.number().int().min(1).nullish().transform((n) => n ?? 1),
});

builder.queryField('books', (t) =>
  t.field({
    type: [BookRef],
    description: 'The catalogue by title, optionally only titles that contain `search`.',
    args: { search: t.arg.string(), limit: t.arg.int({ defaultValue: 20, required: true }), offset: t.arg.int({ defaultValue: 0, required: true }) },
    resolve: (_root, args, { db }) => {
      const { limit, offset } = parsePage(args);
      const where = args.search ? ilike(books.title, `%${args.search.replace(/[\\%_]/g, '\\$&')}%`) : undefined;
      return db.select().from(books).where(where).orderBy(asc(books.title), asc(books.id)).limit(limit).offset(offset);
    },
  }),
);

builder.mutationField('addBook', (t) =>
  t.field({
    type: BookRef,
    description: 'Adds a title. Librarians only.',
    args: { input: t.arg({ type: AddBookInput, required: true }) },
    resolve: async (_root, { input }, ctx) => {
      requireLibrarian(ctx);
      const parsed = addBookSchema.safeParse(input);
      if (!parsed.success) throw new AppError('BAD_USER_INPUT', z.prettifyError(parsed.error));
      const [book] = await ctx.db.insert(books).values(parsed.data).returning();
      return book!;
    },
  }),
);
