import { eq } from 'drizzle-orm';
import { members, type Db, type Member } from '../db/index.js';

export type CurrentMember = Pick<Member, 'id' | 'displayName' | 'role'>;

/** The member behind an `Authorization: Bearer <token>` header, or null. */
export async function authenticate(db: Db, header: string | undefined): Promise<CurrentMember | null> {
  const token = /^Bearer (\S+)$/.exec(header ?? '')?.[1];
  if (!token) return null;
  const [row] = await db
    .select({ id: members.id, displayName: members.displayName, role: members.role })
    .from(members)
    .where(eq(members.token, token));
  return row ?? null;
}
