import { z } from 'zod';

/** Postgres text cannot hold a NUL byte: a query containing one fails with "invalid byte sequence". */
export const hasNul = (s: string): boolean => s.includes('\0');

/** A tool string input that rejects NUL bytes up front, so it never reaches a SQL parameter. */
export const text = () => z.string().refine((s) => !hasNul(s), { message: 'must not contain NUL (\\0) characters' });

/** Decodes a URI template variable (a service name); rejects NUL bytes, which `%00` would otherwise smuggle in. */
export function decodeParam(value: string): string {
  const decoded = decodeURIComponent(value);
  if (hasNul(decoded)) throw new Error('Invalid service name');
  return decoded;
}
