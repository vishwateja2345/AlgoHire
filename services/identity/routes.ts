import { z } from 'zod';
import { ROLES } from '@ph/contracts';
import type { Principal, Role } from '@ph/contracts';
import { Reply, conflict, created, hitWindow, notFound, route, signToken, unauthorized, uuid } from '@ph/kernel';
import type { Ctx, RouteDef, ServiceContext } from '@ph/kernel';
import { isUuid, normalizeEmail, normalizePhone, publicDemoAccounts, toUserView } from './accounts';
import type { UserRow, UserView } from './accounts';
import { GateFullError, dummyHash, hashPasswordGated, verifyPasswordGated } from './passwords';

const intEnv = (name: string, def: number): number => {
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v > 0 ? v : def;
};

/* ---------------------------------------------------------------- schemas (they are also the API documentation) */
const Email = z.email().max(254).describe('E-mail address (case-insensitive; stored lower-cased)');
const Phone = z
  .string()
  .min(10)
  .max(20)
  .refine((s) => normalizePhone(s) !== null, 'phone must be a 10 digit number or an international number (+91...)')
  .describe('Mobile number; 10 digits are read as Indian (+91)');
const NewPassword = z.string().min(8).max(128).describe('At least 8 characters');
const DisplayName = z
  .string()
  .min(1)
  .max(100)
  .refine((s) => s.trim().length > 0, 'name must not be blank');
const RoleEnum = z.enum(ROLES);
const Scope = {
  deptId: z.string().min(1).max(64).optional().describe('Required for role department'),
  hubId: z.string().min(1).max(64).optional().describe('Required for role hub'),
  centreId: z.string().min(1).max(64).optional().describe('Required for role centre'),
};

const UserViewSchema = z.object({
  id: z.string().describe('For candidates this IS the candidateId used by every other service'),
  role: RoleEnum,
  name: z.string(),
  email: z.string().optional(),
  phone: z.string().optional(),
  deptId: z.string().optional(),
  hubId: z.string().optional(),
  centreId: z.string().optional(),
});

const RegisterBody = z.object({ email: Email, phone: Phone, password: NewPassword, name: DisplayName });
const LoginBody = z.object({ email: Email, password: z.string().min(1).max(128) });

/** Which scope claim a role cannot do without (mirrors the users_scope_claims CHECK). */
function scopeIssues(v: { role?: Role; deptId?: string; hubId?: string; centreId?: string }, ctx: z.RefinementCtx): void {
  if (v.role === 'department' && !v.deptId) ctx.addIssue({ code: 'custom', path: ['deptId'], message: 'deptId is required for role department' });
  if (v.role === 'hub' && !v.hubId) ctx.addIssue({ code: 'custom', path: ['hubId'], message: 'hubId is required for role hub' });
  if (v.role === 'centre' && !v.centreId) ctx.addIssue({ code: 'custom', path: ['centreId'], message: 'centreId is required for role centre' });
}

const CreateUserBody = z
  .object({ email: Email, password: NewPassword, role: RoleEnum, name: DisplayName, phone: Phone.optional(), ...Scope })
  .superRefine(scopeIssues);

const MAX_BULK_MINT = 5000;
const MintBody = z
  .object({
    role: RoleEnum.optional().describe('Single mode: role of the token'),
    sub: z.string().min(1).max(100).optional().describe('Single mode: subject (defaults to a fresh uuid). For candidates this is the candidateId'),
    name: z.string().min(1).max(100).optional(),
    ...Scope,
    ttlSec: z.number().int().min(1).max(30 * 24 * 3600).optional().describe('Token lifetime in seconds (default 12 h)'),
    candidateIds: z.array(z.string().min(1).max(100)).min(1).max(MAX_BULK_MINT).optional().describe('Bulk mode: one candidate token per id (max 5000)'),
  })
  .superRefine((v, ctx) => {
    if (v.candidateIds && v.role) ctx.addIssue({ code: 'custom', path: ['candidateIds'], message: 'use either {role,...} or {candidateIds}, not both' });
    if (!v.candidateIds && !v.role) ctx.addIssue({ code: 'custom', path: ['role'], message: 'role is required (or send candidateIds for bulk candidate tokens)' });
    // Scope claims (deptId / hubId / centreId) are deliberately NOT required here: this is a test control, and the service that
    // needs a claim rejects a token without it. Persisted accounts (POST /auth/users) do enforce them.
  });

/* ---------------------------------------------------------------- helpers */
const clientIp = (c: Ctx): string => c.req.ip ?? c.req.socket.remoteAddress ?? 'unknown';

const errorReply = (c: Ctx, status: number, code: string, message: string, headers: Record<string, string> = {}): Reply =>
  new Reply(status, { error: { code, message }, traceId: c.traceId }, headers);

/**
 * Fixed-window limiter in Redis. A Redis outage must not lock everybody out of the platform, so it never refuses because Redis is
 * unreachable; but it must not switch the limit OFF either (anybody who can make Redis slow would get unlimited password guesses):
 * while Redis cannot be asked in time the same window is counted in this process, so the limit still holds per replica.
 */
const localWindows = new Map<string, { n: number; until: number }>();
function localHit(key: string, windowSec: number): number {
  const now = Date.now();
  if (localWindows.size > 50_000) {
    for (const [k, w] of localWindows) if (w.until <= now) localWindows.delete(k);
    if (localWindows.size > 50_000) localWindows.clear();
  }
  const w = localWindows.get(key);
  if (!w || w.until <= now) {
    localWindows.set(key, { n: 1, until: now + windowSec * 1000 });
    return 1;
  }
  return ++w.n;
}

async function overLimit(ctx: ServiceContext, scope: string, ip: string, email: string, limit: number): Promise<number | null> {
  const windowSec = intEnv('AUTH_RATE_WINDOW_SEC', 60);
  let hits: number;
  try {
    hits = await Promise.race([
      hitWindow(ctx.redis, `${scope}:${ip}:${email}`, windowSec),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('rate limiter timeout')), 750).unref()),
    ]);
  } catch (e) {
    ctx.log.warn({ err: (e as Error).message, scope }, 'rate limiter unavailable; counting in this process');
    hits = localHit(`${scope}:${ip}:${email}`, windowSec);
  }
  if (hits <= limit) return null;
  return Math.max(1, windowSec - (Math.floor(Date.now() / 1000) % windowSec));
}

function mintToken(ctx: ServiceContext, p: Principal, ttlSec?: number): string {
  return signToken(p, ctx.cfg.jwtSecret, ttlSec);
}

const principalOf = (u: UserView): Principal => ({
  sub: u.id,
  role: u.role,
  name: u.name,
  ...(u.deptId ? { deptId: u.deptId } : {}),
  ...(u.hubId ? { hubId: u.hubId } : {}),
  ...(u.centreId ? { centreId: u.centreId } : {}),
});

function requireDemo(ctx: ServiceContext): void {
  if (!ctx.cfg.demoMode) throw notFound('demo/test endpoints are disabled (DEMO_MODE=false)', 'DEMO_DISABLED');
}

const USER_COLUMNS = 'id, email, phone, password_hash, role, display_name, dept_id, hub_id, centre_id, created_at';

/** The routes factory never touches `ctx` while building definitions (the OpenAPI generator calls it with a stub). */
export function routes(ctx: ServiceContext): RouteDef[] {
  const registerLimit = () => intEnv('AUTH_REGISTER_RATE_LIMIT', 5);
  const loginLimit = () => intEnv('AUTH_LOGIN_RATE_LIMIT', 10);

  const insertUser = async (u: { email: string; phone: string | null; hash: string; role: Role; name: string; deptId?: string; hubId?: string; centreId?: string }): Promise<UserRow | null> => {
    const { rows } = await ctx.pool.query<UserRow>(
      `insert into users (id, email, phone, password_hash, role, display_name, dept_id, hub_id, centre_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (email) do nothing
       returning ${USER_COLUMNS}`,
      [uuid(), u.email, u.phone, u.hash, u.role, u.name, u.deptId ?? null, u.hubId ?? null, u.centreId ?? null],
    );
    return rows[0] ?? null;
  };

  return [
    route({
      method: 'post',
      path: '/api/v1/auth/register',
      summary: 'Candidate self-registration',
      description:
        'Creates a candidate account (role `candidate`) and signs the caller in. The returned `user.id` is the candidateId every other service uses. ' +
        'E-mail addresses are unique case-insensitively (409 `EMAIL_TAKEN`). Rate limited per IP + e-mail (429 with `Retry-After`).',
      tags: ['Identity'],
      auth: 'public',
      body: RegisterBody,
      response: z.object({ user: UserViewSchema, token: z.string() }),
      handler: async (c) => {
        const b = c.body as z.infer<typeof RegisterBody>;
        const email = normalizeEmail(b.email);
        const wait = await overLimit(ctx, 'register', clientIp(c), email, registerLimit());
        if (wait !== null) return errorReply(c, 429, 'RATE_LIMITED', 'too many attempts, try again later', { 'retry-after': String(wait) });
        let hash: string;
        try {
          hash = await hashPasswordGated(b.password);
        } catch (e) {
          if (e instanceof GateFullError) return errorReply(c, 503, 'BUSY', 'the service is busy, retry in a moment', { 'retry-after': '2' });
          throw e;
        }
        const row = await insertUser({ email, phone: normalizePhone(b.phone), hash, role: 'candidate', name: b.name.trim() });
        if (!row) throw conflict('an account with this e-mail already exists', 'EMAIL_TAKEN');
        const user = toUserView(row);
        return created({ user, token: mintToken(ctx, principalOf(user)) });
      },
    }),

    route({
      method: 'post',
      path: '/api/v1/auth/login',
      summary: 'Sign in with e-mail and password',
      description:
        'Returns a JWT (HS256, claims role/deptId/hubId/centreId, `sub` = user id). An unknown e-mail and a wrong password produce the identical 401 ' +
        'and cost the same CPU time (no account enumeration). Rate limited per IP + e-mail (429 with `Retry-After`).',
      tags: ['Identity'],
      auth: 'public',
      body: LoginBody,
      response: z.object({ token: z.string(), user: UserViewSchema }),
      handler: async (c) => {
        const b = c.body as z.infer<typeof LoginBody>;
        const email = normalizeEmail(b.email);
        const wait = await overLimit(ctx, 'login', clientIp(c), email, loginLimit());
        if (wait !== null) return errorReply(c, 429, 'RATE_LIMITED', 'too many attempts, try again later', { 'retry-after': String(wait) });
        const { rows } = await ctx.pool.query<UserRow>(`select ${USER_COLUMNS} from users where email = $1`, [email]);
        const row = rows[0];
        let valid: boolean;
        try {
          valid = await verifyPasswordGated(b.password, row ? row.password_hash : await dummyHash());
        } catch (e) {
          if (e instanceof GateFullError) return errorReply(c, 503, 'BUSY', 'the service is busy, retry in a moment', { 'retry-after': '2' });
          throw e;
        }
        if (!row || !valid) throw unauthorized('invalid e-mail or password');
        const user = toUserView(row);
        return { token: mintToken(ctx, principalOf(user)), user };
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/auth/me',
      summary: 'Who am I: the account behind the bearer token',
      description:
        'The account behind the bearer token. Tokens minted without an account (demo `mint`, service token) have no database row; ' +
        'then the token claims are returned. The user fields are returned at top level and under `user`.',
      tags: ['Identity'],
      auth: 'any',
      response: UserViewSchema.extend({ user: UserViewSchema }),
      handler: async (c) => {
        const p = c.principal!;
        let view: UserView | null = null;
        if (isUuid(p.sub)) {
          const { rows } = await ctx.pool.query<UserRow>(`select ${USER_COLUMNS} from users where id = $1`, [p.sub]);
          if (rows[0]) view = toUserView(rows[0]);
        }
        const out: UserView = view ?? {
          id: p.sub,
          role: p.role,
          name: p.name ?? '',
          ...(p.deptId ? { deptId: p.deptId } : {}),
          ...(p.hubId ? { hubId: p.hubId } : {}),
          ...(p.centreId ? { centreId: p.centreId } : {}),
        };
        return { ...out, user: out };
      },
    }),

    route({
      method: 'post',
      path: '/api/v1/auth/users',
      summary: 'Create a staff or service account (admin)',
      description: 'Creates an account of any role. Roles department / hub / centre need their scope claim (deptId / hubId / centreId). 409 `EMAIL_TAKEN` for a duplicate e-mail.',
      tags: ['Identity'],
      auth: ['admin'],
      body: CreateUserBody,
      response: z.object({ user: UserViewSchema }),
      handler: async (c) => {
        const b = c.body as z.infer<typeof CreateUserBody>;
        let hash: string;
        try {
          hash = await hashPasswordGated(b.password);
        } catch (e) {
          if (e instanceof GateFullError) return errorReply(c, 503, 'BUSY', 'the service is busy, retry in a moment', { 'retry-after': '2' });
          throw e;
        }
        const row = await insertUser({
          email: normalizeEmail(b.email),
          phone: b.phone ? normalizePhone(b.phone) : null,
          hash,
          role: b.role,
          name: b.name.trim(),
          deptId: b.deptId,
          hubId: b.hubId,
          centreId: b.centreId,
        });
        if (!row) throw conflict('an account with this e-mail already exists', 'EMAIL_TAKEN');
        return created({ user: toUserView(row) });
      },
    }),

    route({
      method: 'post',
      path: '/api/v1/auth/mint',
      summary: 'DEMO/TEST ONLY: mint tokens without passwords (admin, DEMO_MODE=true)',
      description:
        'Scenario-runner control. Single: `{role, sub?, name?, deptId?, hubId?, centreId?, ttlSec?}` -> `{token}`. ' +
        'Bulk: `{candidateIds: [...up to 5000]}` -> `{tokens: {<candidateId>: token}}` (role candidate, sub = candidateId). ' +
        'Disabled (404) when DEMO_MODE is off. The tokens are ordinary JWTs signed with the platform secret.',
      tags: ['Demo & test'],
      auth: ['admin'],
      body: MintBody,
      response: z.union([z.object({ token: z.string(), sub: z.string(), role: RoleEnum }), z.object({ tokens: z.record(z.string(), z.string()) })]),
      handler: async (c) => {
        requireDemo(ctx);
        const b = c.body as z.infer<typeof MintBody>;
        if (b.candidateIds) {
          const tokens: Record<string, string> = {};
          let n = 0;
          for (const id of b.candidateIds) {
            tokens[id] = mintToken(ctx, { sub: id, role: 'candidate' }, b.ttlSec);
            if (++n % 500 === 0) await new Promise((r) => setImmediate(r)); // 5,000 signatures take a second: let health checks and other requests breathe
          }
          return { tokens };
        }
        const sub = b.sub ?? uuid();
        const principal: Principal = {
          sub,
          role: b.role!,
          ...(b.name ? { name: b.name } : {}),
          ...(b.deptId ? { deptId: b.deptId } : {}),
          ...(b.hubId ? { hubId: b.hubId } : {}),
          ...(b.centreId ? { centreId: b.centreId } : {}),
        };
        return { token: mintToken(ctx, principal, b.ttlSec), sub, role: b.role! };
      },
    }),

    route({
      method: 'get',
      path: '/api/v1/auth/demo-accounts',
      summary: 'DEMO ONLY: the seeded demo logins',
      description: 'One login per role (passwords are public by design). Only available when DEMO_MODE=true (404 otherwise).',
      tags: ['Demo & test'],
      auth: 'public',
      response: z.array(z.object({ role: RoleEnum, email: z.string(), password: z.string(), note: z.string() })),
      handler: async () => {
        requireDemo(ctx);
        return publicDemoAccounts();
      },
    }),

    route({
      method: 'get',
      path: '/internal/exams/:examId/invariants',
      summary: 'Identity self-check',
      description: 'IDEN-1 e-mails are unique (case-insensitively); IDEN-2 every account carries the scope claim its role needs; IDEN-3 passwords are stored as scrypt hashes only.',
      tags: ['Internal'],
      auth: 'service',
      params: z.object({ examId: z.string() }),
      handler: async () => {
        const { rows } = await ctx.pool.query(
          `select count(*)::int as users,
                  count(*)::int - count(distinct lower(email))::int as duplicate_emails,
                  count(*) filter (where email <> lower(email))::int as not_lower_cased,
                  count(*) filter (where (role = 'department' and dept_id is null) or (role = 'hub' and hub_id is null) or (role = 'centre' and centre_id is null))::int as missing_scope,
                  count(*) filter (where password_hash not like 'scrypt$%')::int as bad_hashes
             from users`,
        );
        const r = rows[0] as { users: number; duplicate_emails: number; not_lower_cased: number; missing_scope: number; bad_hashes: number };
        return {
          service: 'identity',
          checks: [
            { id: 'IDEN-1', name: 'e-mail addresses are unique (case-insensitive)', ok: r.duplicate_emails === 0 && r.not_lower_cased === 0, detail: { users: r.users, duplicates: r.duplicate_emails, notLowerCased: r.not_lower_cased } },
            { id: 'IDEN-2', name: 'department / hub / centre accounts carry their scope claim', ok: r.missing_scope === 0, detail: { missing: r.missing_scope } },
            { id: 'IDEN-3', name: 'passwords are stored only as scrypt hashes', ok: r.bad_hashes === 0, detail: { offending: r.bad_hashes } },
          ],
        };
      },
    }),
  ];
}
