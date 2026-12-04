import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { ROLES } from '../../libs/contracts/src/roles';

export * from '../../libs/kernel/src/kernel-schema';

const roleList = ROLES.map((r) => `'${r}'`).join(', ');

/**
 * Login accounts. For role `candidate`, `id` IS the candidateId used by every other service (JWT `sub`).
 *
 * The database, not the application, guarantees:
 *  - one account per e-mail address, compared case-insensitively (stored lower-cased + CHECK),
 *  - only known roles,
 *  - the scope claim a role needs (department -> dept_id, hub -> hub_id, centre -> centre_id),
 *  - a password is always stored as a salted scrypt hash, never as clear text.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    phone: text('phone'),
    passwordHash: text('password_hash').notNull(),
    role: text('role').notNull(),
    displayName: text('display_name').notNull(),
    deptId: text('dept_id'),
    hubId: text('hub_id'),
    centreId: text('centre_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('users_email_uq').on(t.email),
    check('users_email_lower', sql`${t.email} = lower(${t.email})`),
    check('users_role_valid', sql.raw(`role in (${roleList})`)),
    check(
      'users_scope_claims',
      sql`(${t.role} <> 'department' or ${t.deptId} is not null) and (${t.role} <> 'hub' or ${t.hubId} is not null) and (${t.role} <> 'centre' or ${t.centreId} is not null)`,
    ),
    check('users_password_is_scrypt', sql`${t.passwordHash} like 'scrypt$%'`),
  ],
);
