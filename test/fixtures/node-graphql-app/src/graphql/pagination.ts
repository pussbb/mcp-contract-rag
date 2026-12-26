import { z } from 'zod';
import { AppError } from '../errors.js';

const page = z.object({ limit: z.number().int().min(1).max(100), offset: z.number().int().min(0) });

/** Checks `limit` and `offset` arguments; throws BAD_USER_INPUT when they are out of range. */
export function parsePage(args: { limit: number; offset: number }): z.infer<typeof page> {
  const parsed = page.safeParse(args);
  if (!parsed.success) throw new AppError('BAD_USER_INPUT', z.prettifyError(parsed.error));
  return parsed.data;
}
