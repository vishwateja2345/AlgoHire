/**
 * Scenario 17: one event type changes shape. Services on the old and new versions run side by side and nothing breaks.
 *
 * Purpose   "Consumers cope with messages arriving twice, late, out of order, or in an older or newer shape." `card.issued` changes from v1
 *           (centre = a string, shift = a number) to v2 (structured centre, shift with times, accommodations, photo version, urgency) per the
 *           contracts. The platform's answer is expand / contract: every v2 consumer also binds v1 and upcasts it; the producer can DUAL PUBLISH a
 *           downcast v1 copy (control plane: /api/v1/ops/event-versions) for consumers that have not been upgraded yet; a version can only be
 *           retired when no live consumer depends on it.
 * Setup     An exam with seated candidates whose admit cards were issued (v2 only, dual publishing off): the legacy-consumer fixture (an OLD BUILD
 *           pinned to card.issued v1 with a strict v1 parser) is alive but starved. Then: dual publishing of v1 is switched on, a cohort of
 *           candidates replaces their photo (admit cards are re-issued: new card.issued events), the contract step is attempted, the legacy
 *           consumer is stopped, the contract step is repeated, and a second cohort is re-issued.
 * Faults    * a consumer that cannot read the new shape (the fixture crashes/dead-letters on anything but v1);
 *           * the contract step attempted too early (must be REFUSED with 409 while a live consumer depends on v1);
 *           * an OLD PRODUCER: a hand-made card.issued v1 message published to the broker (through its management API) as an un-upgraded
 *             admit card service would, which every v2 consumer must still understand (skipped when the broker's management API is unreachable);
 *           * the legacy consumer process is stopped for real (dev-stack supervisor / docker compose; skipped with a note when neither exists).
 * Checks    before the expand step the legacy consumer receives nothing and the v2 consumers (lookup, notifications) process v2 with full fidelity
 *           (the QR check shows district, shift date and start time: fields that exist only in v2); with dual publishing the legacy consumer
 *           receives exactly the v1 copies, parses them strictly, never errors and never sees a duplicate, while lookup and notifications still
 *           process v2 (not the downcast copy) and nobody's dead-letter queue holds a message of this exam; the ledger holds both versions of
 *           every event published during the window and none outside it; retiring v1 is REFUSED (409 VERSION_STILL_IN_USE naming the legacy consumer)
 *           while it is alive and SUCCEEDS once it is stopped (its presence expires); after retirement new events are v2 only and still processed.
 *           The "process v2, not the downcast copy" check found a real bug (the copy shares the message id with the original, so whichever reached a
 *           consumer's inbox first won, and the copy is lossy: half of the re-issued cards lost district and shift date in the lookup read model):
 *           the relay now marks copies (x-downcast-from) and consumers that also bind the original ignore them. The notification text is checked for the
 *           shift start time, a v2-only field, for the same reason.
 * Invariants 8 (every re-issued card replaced the old one everywhere: the old QR token shows invalid, the new one valid, with v2 fidelity) and
 *           9 (the re-issue notification is sent once per candidate on every path), plus every platform invariant at the end.
 * Scale     tiny 40 candidates, 6 per cohort (under two minutes: the contract step has to wait for the stopped consumer's registry presence, 45 s),
 *           small 300 / 20, medium 2,000 / 60, large 10,000 / 120, full 900,000 candidates with 500 per cohort (same flow, bulk run through
 *           the cards workers).
 */
import { randomUUID } from 'node:crypto';
import { sleep } from '@ph/kernel';
import { checkAll, detectProcessControl, ledgerCounts, patientStack, pmap, startComponents, stopComponents } from '../lib/pubworld';
import type { Scenario } from '../lib/runner';
import { until } from '../lib/http';
import { buildSeatedWorld, cardHistory, exportApplicants, makePhoto, mintCandidates, releaseCards, verifyToken, waitForCards } from '../lib/world';

interface LegacyState {
  received: number;
  batches: number;
  errors: number;
  duplicates: number;
  distinctCandidateVersions: number;
  lastItems: Array<{ candidateId: string; version: number; centre: unknown; shift: unknown; seatNo: number; wireVersion: number }>;
  lastErrors: unknown[];
}

interface VersionsEntry {
  type: string;
  current: number;
  versions: number[];
  dualPublish: number[];
  consumers: Array<{ service: string; queue: string; instance: string; versions: number[] }>;
}

const TYPE = 'card.issued';

export const scenario17: Scenario = {
  id: 17,
  slug: 'event-versioning',
  title: 'card.issued changes shape (v1 -> v2): old and new consumers side by side, dual publishing, the old version retired only when nobody needs it',
  invariants: [8, 9],
  level: 'outstanding',
  async run(ctx) {
    const stack = patientStack(ctx.stack); // the control plane and the read models of a shared platform answer slowly at times: wait it out
    const n = ctx.pick({ tiny: 40, small: 300, medium: 2000, large: 10_000, full: 900_000 });
    const k = Math.min(Math.floor(n / 2), ctx.pick({ tiny: 6, small: 20, medium: 60, large: 120, full: 500 }, { useCandidateCount: false }));

    /* ---------------------------------------------------------------- helpers over the control plane and the fixtures */
    const entry = async (): Promise<VersionsEntry> => ((await stack.admin.get<{ events: VersionsEntry[] }>('/api/v1/ops/event-versions')).body.events.find((e) => e.type === TYPE))!;
    const setDual = async (versions: number[]) => stack.admin.post('/api/v1/ops/event-versions/dual-publish', { type: TYPE, versions });
    const legacy = async (): Promise<LegacyState | null> => {
      const r = await stack.admin.get<LegacyState>('/api/v1/ops/sim/legacy-consumer/state', { ok: [502, 503, 504] });
      return r.status === 200 ? r.body : null;
    };
    const dlqHoldsThisExam = async (queue: string): Promise<number> => {
      const r = await stack.admin.get<{ messages: Array<{ body: unknown }> }>(`/api/v1/ops/dlq/${queue}`, { query: { limit: 100 }, ok: [404] });
      return (r.body?.messages ?? []).filter((m) => JSON.stringify(m.body).includes(ctx.examId)).length;
    };

    // never leave the stack in a migration state: dual publishing off, the legacy consumer running
    ctx.onCleanup(async () => { await setDual([]); });

    /* ---------------------------------------------------------------- the world: seated candidates, admit cards issued (v2 only) */
    const world = await ctx.step(`build the world: ${n} seated candidates`, () => buildSeatedWorld(ctx, n, { forCards: true }));
    const people = await exportApplicants(ctx);
    const byId = new Map(people.map((p) => [p.candidateId, p]));
    await setDual([]);
    const consumersOf = (e: VersionsEntry) => e.consumers.map((c) => `${c.service}:${c.versions.join('/')}`).sort();
    const complete = (e: VersionsEntry) => consumersOf(e).includes('legacy-consumer:1') && consumersOf(e).some((c) => c.startsWith('lookup:1/2')) && consumersOf(e).some((c) => c.startsWith('notifications:1/2'));
    // consumers announce themselves every 10 s: the fixture may have been restarted by the previous run a moment ago
    const base = await until('every card.issued consumer has announced itself in the registry', async () => {
      const e = await entry();
      return complete(e) ? e : false;
    }, { timeoutMs: 90_000, everyMs: 2000 }).catch(() => entry());
    ctx.check('the registry knows card.issued at v2 (current) with v1 history; dual publishing is off', base.current === 2 && base.versions.join() === '1,2' && base.dualPublish.length === 0, base);
    ctx.check('live consumers: lookup and notifications understand v1 and v2, the legacy consumer only v1', complete(base), consumersOf(base));
    const l0 = await legacy();
    ctx.check('the legacy fixture reports its receipt and error counters', l0 !== null);

    const { runId } = await ctx.step('release the admit cards: v2 events only, nobody dual publishes', () => releaseCards(ctx));
    await waitForCards(ctx, { runId, expected: n });
    const counts0 = await ledgerCounts({ stack, examId: ctx.examId });
    ctx.check('the ledger holds card.issued at v2 only for this exam so far', (counts0['card.issued.v2'] ?? 0) > 0 && !counts0['card.issued.v1'], counts0);
    const l1 = await legacy();
    if (l0 && l1) ctx.eq('the legacy consumer (pinned to v1) received nothing: it is starved, not broken', [l1.received - l0.received, l1.errors - l0.errors], [0, 0]);

    /* ---------------------------------------------------------------- the v2 consumers' fidelity baseline */
    const ids = world.pop.ids();
    const pick = (list: string[], count: number, offset: number) => list.slice(offset, offset + count);
    const cohortB = pick(ctx.rng.shuffle([...ids]), k, 0);
    const cohortC = pick(ctx.rng.shuffle(ids.filter((i) => !cohortB.includes(i))), k, 0);
    const clients = await mintCandidates(ctx, [...cohortB, ...cohortC]);
    const fidelityOnce = async (candidateId: string, minVersion: number): Promise<string[]> => {
      const h = await cardHistory(ctx, candidateId);
      const live = h.versions.find((v) => v.status === 'ISSUED');
      const bad: string[] = [];
      if (!live || live.version < minVersion) return [`${candidateId}: no live version >= ${minVersion}`];
      const v = await verifyToken(ctx, live.token);
      const sh = v.shift as { label?: string; date?: string; startTime?: string } | undefined;
      if (!v.valid || v.status !== 'VALID' || v.cardVersion !== live.version) bad.push(`${candidateId}: QR check says ${v.status} v${v.cardVersion}`);
      if (!v.centre?.name || !v.centre.district) bad.push(`${candidateId}: centre without district ${JSON.stringify(v.centre)} (the v1 shape has none)`);
      if (!sh?.label || !sh.date || !sh.startTime) bad.push(`${candidateId}: shift without date/time ${JSON.stringify(sh)} (the v1 shape has none)`);
      for (const old of h.versions.filter((x) => x.version < live.version)) {
        const o = await verifyToken(ctx, old.token);
        if (o.valid || o.status === 'VALID') bad.push(`${candidateId}: the replaced card v${old.version} still verifies as valid`);
      }
      const mine = clients.get(candidateId);
      if (mine) {
        const cs = (await mine.get(`/api/v1/exams/${ctx.examId}/cards/me/status`, { ok: [404] })).body as { state?: string; version?: number; centre?: { district?: string }; shift?: { date?: string; startTime?: string } };
        if (cs?.state !== 'READY' || cs.version !== live.version || !cs.centre?.district || !cs.shift?.date) bad.push(`${candidateId}: card status ${JSON.stringify(cs)}`);
      }
      return bad;
    };
    /** The read model is fed by events: give it a moment, then report what is still wrong. */
    const v2Fidelity = async (candidateId: string, minVersion: number): Promise<string[]> => {
      const deadline = Date.now() + 30_000;
      let bad = await fidelityOnce(candidateId, minVersion);
      while (bad.length > 0 && Date.now() < deadline) {
        await sleep(500);
        bad = await fidelityOnce(candidateId, minVersion);
      }
      return bad;
    };
    const sampleA = pick(ctx.rng.shuffle([...ids]), Math.min(15, n), 0);
    const badA = (await pmap(sampleA, 8, (id) => v2Fidelity(id, 1))).flat();
    checkAll(ctx, 'v2 consumers process v2 with full fidelity (QR check shows district, shift date and time)', badA, sampleA.length);

    /* ---------------------------------------------------------------- expand: dual publish v1 next to v2 */
    const reissue = async (cohort: string[], label: string) => {
      await pmap(cohort, 8, async (id, i) => {
        const r = await clients.get(id)!.req('PUT', `/api/v1/exams/${ctx.examId}/applications/me/photo`, { raw: makePhoto(`${label}:${i}`), headers: { 'content-type': 'image/png' } });
        if (r.body?.unchanged) throw new Error(`photo of ${id} was not replaced`);
      });
      await until(
        `${cohort.length} cards re-issued (${label})`,
        async () => {
          const hs = await pmap(cohort, 8, (id) => cardHistory(ctx, id));
          return hs.every((h) => h.liveVersion !== null && h.liveVersion >= 2 && h.versions.some((v) => v.status === 'ISSUED' && v.version === h.liveVersion));
        },
        { timeoutMs: 120_000, everyMs: 500 },
      );
    };
    const reissued = async (cohort: string[], label: string, expectLegacy: boolean, c0: Record<string, number>, lBefore: LegacyState | null) => {
      const bad = (await pmap(cohort, 8, (id) => v2Fidelity(id, 2))).flat();
      checkAll(ctx, `${label}: lookup (v2 consumer) holds every re-issued card with v2 fidelity (QR check and card status), the replaced card is invalid`, bad, cohort.length);
      const notes = await until(
        `${label}: one CARD_REISSUED notification per candidate`,
        async () => {
          const rs = await pmap(cohort, 8, async (id) => ((await clients.get(id)!.get<{ notifications: Array<{ kind: string; text: string }> }>(`/api/v1/exams/${ctx.examId}/notifications/me`)).body.notifications.filter((x) => x.kind === 'CARD_REISSUED')));
          return rs.every((x) => x.length >= 1) ? rs : false;
        },
        { timeoutMs: 240_000, everyMs: 700 },
      );
      // the text names the shift's start time: a field that exists only in card.issued v2 (a message built from the downcast v1 copy would lack it)
      const facts = await pmap(cohort, 8, async (id) => {
        const live = (await cardHistory(ctx, id)).versions.find((v) => v.status === 'ISSUED');
        const q = live ? await verifyToken(ctx, live.token) : null;
        return { id, startTime: ((q?.shift as { startTime?: string } | undefined)?.startTime ?? '') as string };
      });
      const textBad = notes.flatMap((x, i) => {
        const f = facts[i]!;
        const t = x[0]?.text ?? '';
        if (x.length !== 1) return [`${f.id}: ${x.length} CARD_REISSUED notifications`];
        if (!t.includes('earlier card is invalid')) return [`${f.id}: the text does not say the earlier card is invalid: "${t}"`];
        if (!f.startTime || !t.includes(f.startTime)) return [`${f.id}: the text lacks the shift start time "${f.startTime}" that only v2 carries: "${t}"`];
        return [];
      });
      checkAll(ctx, `${label}: notifications (a v2 consumer) sent exactly one CARD_REISSUED per candidate, with the new shift time (a v2-only field) in the text`, textBad, cohort.length);
      const c1 = await ledgerCounts({ stack, examId: ctx.examId });
      const dv1 = (c1['card.issued.v1'] ?? 0) - (c0['card.issued.v1'] ?? 0);
      const dv2 = (c1['card.issued.v2'] ?? 0) - (c0['card.issued.v2'] ?? 0);
      if (expectLegacy) ctx.check(`${label}: the ledger holds BOTH versions of every card.issued published in the window (dual publishing)`, dv2 >= 1 && dv1 === dv2, { v1: dv1, v2: dv2 });
      else ctx.check(`${label}: after the contract step the new events are v2 only (no v1 copy)`, dv2 >= 1 && dv1 === 0, { v1: dv1, v2: dv2 });
      const lNow = await legacy();
      if (lBefore && lNow) {
        const gotItems = lNow.received - lBefore.received;
        if (expectLegacy) {
          ctx.check(`${label}: the legacy consumer received the v1 copies (at least ${cohort.length} items) and never failed`, gotItems >= cohort.length && lNow.errors === lBefore.errors && lNow.duplicates === lBefore.duplicates, { items: gotItems, errors: lNow.errors - lBefore.errors, duplicates: lNow.duplicates - lBefore.duplicates });
          const seen = new Map(lNow.lastItems.map((i) => [i.candidateId, i]));
          const mine = cohort.map((id) => seen.get(id)).filter(Boolean);
          if (mine.length > 0) ctx.check(`${label}: what it parsed is the OLD shape: centre is a string, shift a number, wire version 1`, mine.every((i) => typeof i!.centre === 'string' && typeof i!.shift === 'number' && i!.wireVersion === 1), mine.slice(0, 2));
          else ctx.log(`${label}: the legacy consumer's last-items window no longer shows this cohort (other traffic); relying on counters`);
        } else ctx.check(`${label}: the (stopped or starved) legacy consumer is unaffected`, lNow.errors === lBefore.errors, { errors: lNow.errors - lBefore.errors });
      }
      const held: Record<string, number> = {};
      for (const q of ['q.lookup.cards', 'q.notifications.inputs', 'q.legacy.cards', 'q.ledger.all']) held[q] = await dlqHoldsThisExam(q);
      ctx.check(`${label}: no message of this exam sits in the dead-letter queue of any card.issued consumer`, Object.values(held).every((x) => x === 0), held);
      return c1;
    };

    await ctx.step('expand: dual publish card.issued v1 next to v2', async () => {
      await setDual([1]);
      const e = await entry();
      ctx.eq('the control plane shows dual publishing of v1', e.dualPublish, [1]);
    });
    const cB0 = await ledgerCounts({ stack, examId: ctx.examId });
    const lB0 = await legacy();
    await ctx.step(`${k} candidates replace their photo (cohort B): their cards are re-issued while both versions are published`, async () => {
      await reissue(cohortB, 'cohort B');
    });
    const cB1 = await ctx.step('cohort B: v2 consumers, the legacy consumer, the ledger and the dead-letter queues', () => reissued(cohortB, 'cohort B', true, cB0, lB0));

    /* ---------------------------------------------------------------- an old producer: a v1 message newer consumers must still read */
    await ctx.step('an un-upgraded producer publishes card.issued v1: the v2 consumers upcast it', async () => {
      const amqp = new URL(process.env.AMQP_URL ?? 'amqp://ph:ph@localhost:5672');
      const mgmt = (process.env.RABBITMQ_MGMT_URL ?? `http://${amqp.hostname}:15672`).replace(/\/$/, '');
      const vhost = encodeURIComponent(decodeURIComponent(amqp.pathname.slice(1)) || '/');
      const auth = Buffer.from(`${decodeURIComponent(amqp.username || 'ph')}:${decodeURIComponent(amqp.password || 'ph')}`).toString('base64');
      const before = (await world_readModel()).cardVersions;
      const lBefore = await legacy();
      const candidateId = randomUUID();
      const env = {
        id: randomUUID(),
        type: TYPE,
        version: 1,
        examId: ctx.examId,
        occurredAt: new Date().toISOString(),
        producer: 'admitcards',
        traceId: `scn17${randomUUID().slice(0, 8)}`,
        payload: { items: [{ candidateId, rollNo: 'SG26999999', version: 1, token: `SCN17-${randomUUID().slice(0, 8)}`, objectKey: `cards/${ctx.examId}/${candidateId}/v1.pdf`, centre: 'Old Build Centre', shift: 2, seatNo: 7, issuedAt: new Date().toISOString() }] },
      };
      let routed: boolean | null = null;
      try {
        const r = await fetch(`${mgmt}/api/exchanges/${vhost}/ph.events/publish`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Basic ${auth}` },
          body: JSON.stringify({ properties: { message_id: env.id, delivery_mode: 2, content_type: 'application/json' }, routing_key: 'card.issued.v1', payload: JSON.stringify(env), payload_encoding: 'string' }),
          signal: AbortSignal.timeout(8000),
        });
        routed = r.ok ? ((await r.json()) as { routed: boolean }).routed : null;
      } catch {
        routed = null;
      }
      if (!ctx.check('the broker management API answered the old-producer publish request', routed !== null, { managementUrl: mgmt })) return;
      ctx.check('the v1 message was routed to the queues that bind card.issued.v1', routed === true, { routed });
      const after = await until('the lookup read model applied the v1 message', async () => ((await world_readModel()).cardVersions > before ? world_readModel() : false), { timeoutMs: 30_000, everyMs: 500 });
      ctx.check('lookup (a v2 consumer) upcast the old-shape message and projected it (one more card version in its read model)', after.cardVersions === before + 1, { before, after: after.cardVersions });
      if (lBefore) {
        const lAfter = await until('the legacy consumer received the v1 message', async () => {
          const s = await legacy();
          return s && s.received > lBefore.received ? s : false;
        }, { timeoutMs: 30_000, everyMs: 500 });
        ctx.check('the legacy consumer received it too (it is a v1 message) and parsed it', lAfter.errors === lBefore.errors && lAfter.lastItems.some((i) => i.candidateId === candidateId && i.centre === 'Old Build Centre'), { errors: lAfter.errors - lBefore.errors });
      }
    });
    async function world_readModel(): Promise<{ cardVersions: number }> {
      const s = await stack.admin.get<{ projections: { cardVersions: { count: number } } }>(`/api/v1/exams/${ctx.examId}/readmodel/status`);
      return { cardVersions: s.body.projections.cardVersions.count };
    }

    /* ---------------------------------------------------------------- contract: refused while the legacy consumer lives */
    await ctx.step('contract, too early: retiring v1 is REFUSED while the legacy consumer is alive', async () => {
      const r = await stack.admin.post('/api/v1/ops/event-versions/retire', { type: TYPE, version: 1 }, { ok: [409] });
      const blockers = (r.body?.error?.details?.blockers ?? r.body?.blockers ?? []) as Array<{ service: string; versions: number[] }>;
      ctx.check('409 VERSION_STILL_IN_USE, naming the legacy consumer and only it', r.status === 409 && r.body?.error?.code === 'VERSION_STILL_IN_USE' && blockers.length >= 1 && blockers.every((b) => b.service === 'legacy-consumer'), { status: r.status, body: r.body });
      const e = await entry();
      ctx.eq('dual publishing is still on (nothing was retired)', e.dualPublish, [1]);
    });

    /* ---------------------------------------------------------------- stop the legacy consumer, then contract */
    const pc = detectProcessControl();
    if (pc.kind === 'none') {
      ctx.check('a process manager is available to stop the legacy consumer and verify retirement', false, 'Run on the stack host with SCENARIO_PROCESS_CONTROL=compose, or use the local development supervisor.');
    } else {
      ctx.onCleanup(async () => {
        await startComponents(['legacy-consumer'], pc);
      });
      await ctx.step(`the legacy consumer is stopped (${pc.kind}); the registry notices when its presence expires (45 s)`, async () => {
        await stopComponents(['legacy-consumer'], pc);
        const r = await until(
          'v1 can be retired (no live consumer depends on it)',
          async () => {
            const x = await stack.admin.post('/api/v1/ops/event-versions/retire', { type: TYPE, version: 1 }, { ok: [409] });
            return x.status === 200 ? x : false;
          },
          { timeoutMs: 120_000, everyMs: 2500 },
        );
        ctx.check('retiring v1 now SUCCEEDS', r.status === 200 && r.body.retired === 1, r.body);
        const e = await entry();
        ctx.check('dual publishing of v1 is off and no consumer is bound to v1 any more', e.dualPublish.length === 0 && !e.consumers.some((c) => c.versions.includes(1) && !c.versions.includes(2)), e);
        // a producer's relay reads the dual-publish setting at most once a second (libs/kernel/src/messaging/eventconfig.ts DualPublishCache): events
        // published in the first second after the contract step may still carry the v1 copy, by design
        await sleep(3_000);
      });
      const cC0 = await ledgerCounts({ stack, examId: ctx.examId });
      await ctx.step(`${k} more candidates replace their photo (cohort C): v2 only now, still processed everywhere`, async () => {
        await reissue(cohortC, 'cohort C');
        await reissued(cohortC, 'cohort C', false, cC0, null);
      });
      await ctx.step('the legacy consumer is started again (upgraded builds are the real fix; the fixture just comes back)', async () => {
        await startComponents(['legacy-consumer'], pc);
        const s = await until('the legacy consumer answers again', async () => legacy(), { timeoutMs: 60_000, everyMs: 1000 }).catch(() => null);
        ctx.check('the fixture is back (it will starve again: nothing publishes v1 any more)', s !== null, {});
      });
    }
    void cB1;
  },
};

