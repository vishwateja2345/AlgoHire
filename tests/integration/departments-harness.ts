import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { departmentDigest } from '@ph/domain';
import { FakeClock, createHttpApp, createLogger, createTestDb, loadConfig, setRuntime, signToken, withTx } from '@ph/kernel';
import type { TestDb } from '@ph/kernel';
import { deliverDue } from '../../services/departments/delivery';
import type { DeliveryEnv, DeliveryReport } from '../../services/departments/delivery';
import { applySelectionRevised } from '../../services/departments/handlers';
import { routes } from '../../services/departments/routes';
import { simRoutes } from '../../simulators/department-endpoint/routes';
import { DepartmentSim } from '../../simulators/department-endpoint/sim';

/**
 * Harness for the departments service: real Postgres with real migrations (triggers included), the real consumer, delivery
 * loop and routes, and the real department-endpoint simulator mounted on an ephemeral port, all sharing one FakeClock so
 * the "exam clock" can be advanced a day in one line.
 */
export const T0 = '2026-12-12T04:30:00.000Z';

export class DeptHarness {
  readonly clock = new FakeClock(Date.parse(T0));
  readonly log = createLogger('departments-test', 'test', 'silent');
  readonly sim = new DepartmentSim(this.clock);
  readonly cfg = loadConfig('departments', 8112, { database: false });
  readonly secrets = new Map<string, string>();
  simUrl = '';
  baseUrl = '';
  private servers: Server[] = [];
  env: DeliveryEnv;

  constructor(
    readonly db: TestDb,
    readonly examId: string,
  ) {
    this.env = { pool: db.pool, clock: this.clock, log: this.log, timeoutMs: 1_500 };
    setRuntime({ service: 'departments', instance: 'departments@test', clock: this.clock });
  }

  static async create(examId: string, db?: TestDb): Promise<DeptHarness> {
    return new DeptHarness(db ?? (await createTestDb('departments')), examId);
  }

  now(): Date {
    return this.clock.now(this.examId);
  }
  nowIso(): string {
    return this.clock.iso(this.examId);
  }
  advance(ms: number): void {
    this.clock.advance(ms, this.examId);
  }
  /** move the exam clock to an absolute instant */
  advanceTo(at: Date | number): void {
    this.clock.advance(+at - this.now().getTime(), this.examId);
  }

  /* ------------------------------------------------------------ servers */

  private listen(app: ReturnType<typeof createHttpApp>): Promise<string> {
    return new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
      this.servers.push(s);
    });
  }

  async startSim(): Promise<string> {
    this.simUrl = await this.listen(createHttpApp({ cfg: this.cfg, routes: simRoutes(this.sim), pool: null, ready: async () => ({}), mountInfra: () => undefined, serveApi: true }));
    return this.simUrl;
  }

  async startHttp(demoMode = true): Promise<string> {
    this.baseUrl = await this.listen(
      createHttpApp({ cfg: this.cfg, routes: routes({ pool: this.db.pool, clock: this.clock, log: this.log, demoMode }), pool: this.db.pool, ready: async () => ({}), mountInfra: () => undefined, serveApi: true }),
    );
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    await Promise.all(this.servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    this.servers = [];
  }

  token(role: string, deptId?: string, sub = `${role}-1`): string {
    return signToken({ sub, role: role as never, ...(deptId ? { deptId } : {}) }, this.cfg.jwtSecret);
  }

  async http(method: string, path: string, o: { role?: string; deptId?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; body: any; headers: Headers }> {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.body !== undefined) headers['content-type'] = 'application/json';
    if (o.role) headers.authorization = `Bearer ${this.token(o.role, o.deptId)}`;
    const res = await fetch(this.baseUrl + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
  }

  url(p: string): string {
    return `/api/v1/exams/${this.examId}/departments${p}`;
  }

  /* ------------------------------------------------------------ data */

  /** Inserts a department directly (fast path for loops); its webhook points at the simulator and the sim learns the secret. */
  async addDepartment(deptId: string, o: { name?: string; webhook?: boolean | string; posts?: Array<{ postId: string; title: string; vacancies: number }> } = {}): Promise<string> {
    const secret = randomBytes(24).toString('hex');
    const url = o.webhook === false ? null : typeof o.webhook === 'string' ? o.webhook : `${this.simUrl}/hook/${deptId}`;
    await this.db.pool.query(`insert into departments (exam_id, dept_id, name, webhook_url, secret, created_at, updated_at) values ($1, $2, $3, $4, $5, $6, $6)`, [this.examId, deptId, o.name ?? `Department ${deptId}`, url, secret, this.now()]);
    for (const p of o.posts ?? []) await this.db.pool.query(`insert into posts (exam_id, post_id, dept_id, title, vacancies) values ($1, $2, $3, $4, $5)`, [this.examId, p.postId, deptId, p.title, p.vacancies]);
    this.secrets.set(deptId, secret);
    this.sim.controlDept(deptId, { secret });
    return secret;
  }

  /** The selection.revised payload a department gets for a revision (a deterministic list so digests verify). */
  notice(deptId: string, revision: number, o: { reason?: string; selected?: string[]; removed?: string[]; added?: string[] } = {}) {
    const no = Number(deptId.replace(/\D/g, '')) || 1;
    const selected = (o.selected ?? [`SG26${String(no).padStart(2, '0')}0001`, `SG26${String(no).padStart(2, '0')}0002`]).map((rollNo, i) => ({
      rollNo,
      candidateId: `c-${rollNo}`,
      name: `Candidate ${rollNo}`,
      rank: i + 1,
      normalisedX100: 9000 - i * 25 - revision,
    }));
    const posts = [{ postId: `${deptId}-P1`, title: 'Clerk', vacancies: 2, selected, added: o.added ?? (revision === 1 ? selected.map((s) => s.rollNo) : []), removed: o.removed ?? [] }];
    return {
      revision,
      deptId,
      kind: revision === 1 ? ('INITIAL' as const) : ('REVISION' as const),
      reason: o.reason ?? (revision === 1 ? 'Initial publication' : `Correction ${revision}`),
      digest: departmentDigest(posts),
      publishedAt: this.nowIso(),
      posts,
    };
  }

  /** What the departments consumer does for one message: inbox row + handler in one transaction (a repeated id is a no-op). */
  async deliverNotice(deptId: string, revision: number, o: Parameters<DeptHarness['notice']>[2] & { id?: string } = {}): Promise<'appended' | 'duplicate' | 'stale' | 'inbox-duplicate'> {
    const id = o.id ?? randomUUID();
    const payload = this.notice(deptId, revision, o);
    return withTx(this.db.pool, async (tx) => {
      const ins = await tx.query(`insert into inbox (consumer, message_id) values ('q.departments.inputs', $1) on conflict do nothing`, [id]);
      if (ins.rowCount === 0) return 'inbox-duplicate' as const;
      return applySelectionRevised(tx, this.clock, { id, type: 'selection.revised', version: 1, examId: this.examId, occurredAt: this.nowIso(), producer: 'results', traceId: 't', payload });
    });
  }

  /** One tick of the delivery loop for this exam. */
  tick(env: Partial<DeliveryEnv> = {}): Promise<DeliveryReport> {
    return deliverDue({ ...this.env, ...env }, { examId: this.examId });
  }

  async deliveries(deptId?: string) {
    return (await this.db.pool.query(`select dept_id, seq, state, attempts, next_attempt_at, last_status, last_error, delivered_at from deliveries where exam_id = $1 ${deptId ? 'and dept_id = $2' : ''} order by dept_id, seq`, deptId ? [this.examId, deptId] : [this.examId])).rows;
  }

  async feedOf(deptId: string) {
    return (await this.db.pool.query(`select seq, revision, event_id, kind from feed where exam_id = $1 and dept_id = $2 order by seq`, [this.examId, deptId])).rows;
  }

  async count(table: string, where = ''): Promise<number> {
    return (await this.db.pool.query(`select count(*)::int as n from ${table} where exam_id = $1 ${where}`, [this.examId])).rows[0].n;
  }
}
