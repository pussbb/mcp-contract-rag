import type { CurrentMember } from '../auth/authenticate.js';
import type { Db } from '../db/index.js';
import { AppError } from '../errors.js';
import type { LoanRules } from '../loans/service.js';

export interface Context {
  db: Db;
  rules: LoanRules;
  /** The signed-in member, or null for anonymous requests. */
  currentMember: CurrentMember | null;
}

/** The signed-in member; throws UNAUTHENTICATED for anonymous requests. */
export function requireMember(ctx: Context): CurrentMember {
  if (!ctx.currentMember) throw new AppError('UNAUTHENTICATED', 'Sign in first');
  return ctx.currentMember;
}

export function requireLibrarian(ctx: Context): CurrentMember {
  const member = requireMember(ctx);
  if (member.role !== 'librarian') throw new AppError('FORBIDDEN', 'Librarians only');
  return member;
}
