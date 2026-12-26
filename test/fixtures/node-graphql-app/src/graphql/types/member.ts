import type { CurrentMember } from '../../auth/authenticate.js';
import { memberRole } from '../../db/index.js';
import { builder } from '../builder.js';

export const MemberRole = builder.enumType('MemberRole', { values: memberRole.enumValues });

export const MemberRef = builder.objectRef<CurrentMember>('Member');

MemberRef.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    displayName: t.exposeString('displayName'),
    role: t.expose('role', { type: MemberRole }),
  }),
});

builder.queryField('me', (t) =>
  t.field({
    type: MemberRef,
    nullable: true,
    description: 'The signed-in member, null for anonymous requests.',
    resolve: (_root, _args, ctx) => ctx.currentMember,
  }),
);
