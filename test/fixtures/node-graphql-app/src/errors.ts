export type ErrorCode = 'UNAUTHENTICATED' | 'FORBIDDEN' | 'NOT_FOUND' | 'BAD_USER_INPUT' | 'NO_COPIES_LEFT' | 'LOAN_LIMIT';

/** A failure the client may see. The plugin copies `code` to `extensions.code`; other errors are masked. */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
