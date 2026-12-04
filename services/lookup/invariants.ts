import type { LookupService } from './service';
import { canonicalJson } from './cardstate';
import { isVisible } from './gate';
import type { GateRevision } from './gate';
import { computeStats } from './stats';

export interface Check {
  id: string;
  name: string;
  ok: boolean;
  detail: unknown;
}

/**
 * LOOK-1..8, computed from this service's own database (and its Redis cache keys). These are the guarantees the scenario runner and
 * reviewers assert; several of them are also enforced by the database itself (CHECKs, partial unique index, guard triggers), the
 * checks here prove the data actually satisfies them.
 */
export async function lookupInvariants(svc: LookupService, examId: string): Promise<{ service: 'lookup'; checks: Check[] }> {
  const { pool, clock } = svc.d;
  const nowMs = clock.nowMs(examId);
  const q = async (sql: string, params: unknown[] = [examId]) => (await pool.query(sql, params)).rows;

  const revs = await q(
    `select rv.revision, rv.status, rv.count, rv.received, rv.publish_at, rv.published_at,
            (select count(*)::int from result_rows r where r.exam_id = rv.exam_id and r.revision = rv.revision) as actual
       from result_revisions rv where rv.exam_id = $1 order by rv.revision`,
  );
  const asGate = (r: any): GateRevision => ({ revision: r.revision, kind: null, status: r.status, publishAtMs: r.publish_at ? r.publish_at.getTime() : null, reason: null, keyVersion: null, specVersion: null });
  const visibleNow = new Set(revs.map(asGate).filter((g) => isVisible(g, nowMs)).map((g) => g.revision));
  const withdrawn = new Set<number>(revs.filter((r) => r.status === 'WITHDRAWN').map((r) => r.revision));

  // cache keys that exist for this exam's results: tracked per visible-revision set in resvk:<exam> (score = expiry)
  const redisNow = Date.now();
  const live = await svc.guard.run(async (r) => {
    await r.zremrangebyscore(`resvk:${examId}`, '-inf', `(${redisNow}`);
    return r.zrangebyscore(`resvk:${examId}`, redisNow, '+inf');
  });
  const cachedSets = live ?? [];
  const cachedRevs = new Set<number>(cachedSets.flatMap((vk) => vk.split('-').filter(Boolean).map(Number)));

  const checks: Check[] = [];

  // LOOK-1
  const cachedNotVisible = [...cachedRevs].filter((n) => !visibleNow.has(n));
  const early = revs.filter((r) => r.publish_at && r.published_at && r.published_at < r.publish_at).map((r) => r.revision);
  checks.push({
    id: 'LOOK-1',
    name: 'no revision is served, marked published or cached before its announced minute',
    ok: cachedNotVisible.length === 0 && early.length === 0,
    detail: { now: new Date(nowMs).toISOString(), visibleRevisions: [...visibleNow], cachedRevisionSets: cachedSets, cachedButNotVisible: cachedNotVisible, publishedBeforeAnnouncedMinute: early, redis: live === undefined ? 'unavailable' : 'checked' },
  });

  // LOOK-2
  const twoValid = await q(`select candidate_id, count(*)::int as n from card_versions where exam_id = $1 and status = 'VALID' group by candidate_id having count(*) > 1 limit 20`);
  const oldValid = await q(
    `select v.candidate_id, v.version from card_versions v where v.exam_id = $1 and v.status = 'VALID'
        and exists (select 1 from card_versions n where n.exam_id = v.exam_id and n.candidate_id = v.candidate_id and n.version > v.version) limit 20`,
  );
  checks.push({ id: 'LOOK-2', name: 'at most one VALID card version per candidate, and it is the newest', ok: twoValid.length === 0 && oldValid.length === 0, detail: { candidatesWithTwoValid: twoValid, validButSuperseded: oldValid } });

  // LOOK-3
  const notReady = revs.filter((r) => r.status === 'READY' && (r.received !== r.count || r.actual !== r.count));
  checks.push({
    id: 'LOOK-3',
    name: 'READY revisions hold exactly the announced number of rows (received == count)',
    ok: notReady.length === 0,
    detail: { revisions: revs.map((r) => ({ revision: r.revision, status: r.status, count: r.count, received: r.received, rows: r.actual })), violations: notReady.map((r) => r.revision) },
  });

  // LOOK-4
  const stillValid = await q(`select count(*)::int as n from card_versions where exam_id = $1 and invalidated_at is not null and status = 'VALID'`);
  const recent = await q(`select token, rev from card_versions where exam_id = $1 and status <> 'VALID' and updated_at > now() - interval '30 seconds' limit 200`);
  // a cached VALID body only counts as stale if it is OLDER than this card's own row (a newer revision means another exam sharing the token changed later)
  const staleCache = (
    (await svc.guard.run(async (r) => {
      const cached = await Promise.all(recent.map((x) => r.hmget(`verify:${x.token}`, 'rev', 'body')));
      return recent.filter((x, i) => cached[i]![1] !== null && Number(cached[i]![0]) <= Number(x.rev) && JSON.parse(cached[i]![1]!).valid === true).map((x) => String(x.token).slice(0, 12));
    })) ?? []
  ) as string[];
  checks.push({
    id: 'LOOK-4',
    name: 'every invalidated or superseded card token is not VALID (database and verify cache)',
    ok: stillValid[0].n === 0 && staleCache.length === 0,
    detail: { validDespiteInvalidation: stillValid[0].n, recentlyInvalidatedChecked: recent.length, cachedAsValid: staleCache },
  });

  // LOOK-5
  const visibleWithdrawn = [...visibleNow].filter((n) => withdrawn.has(n));
  const cachedWithdrawn = [...cachedRevs].filter((n) => withdrawn.has(n));
  checks.push({
    id: 'LOOK-5',
    name: 'no WITHDRAWN revision is visible or cached',
    ok: visibleWithdrawn.length === 0 && cachedWithdrawn.length === 0,
    detail: { withdrawn: [...withdrawn], visibleWithdrawn, cachedWithdrawn },
  });

  // LOOK-6
  const drift = revs.filter((r) => r.received !== r.actual);
  checks.push({ id: 'LOOK-6', name: 'every revision counts exactly the rows it stores (received == stored rows)', ok: drift.length === 0, detail: { violations: drift.map((r) => ({ revision: r.revision, received: r.received, rows: r.actual })) } });

  // LOOK-7
  const split = await q(
    `select cc.candidate_id, cc.state, cc.version from cards_current cc left join card_versions cv on cv.exam_id = cc.exam_id and cv.token = cc.token
      where cc.exam_id = $1 and ((cc.state = 'ISSUED') is distinct from (coalesce(cv.status, '') = 'VALID')) limit 20`,
  );
  const validButNotCurrent = await q(
    `select cv.candidate_id from card_versions cv left join cards_current cc on cc.exam_id = cv.exam_id and cc.candidate_id = cv.candidate_id
      where cv.exam_id = $1 and cv.status = 'VALID' and cc.state is distinct from 'ISSUED' limit 20`,
  );
  checks.push({ id: 'LOOK-7', name: "each candidate's current card agrees with their card versions", ok: split.length === 0 && validButNotCurrent.length === 0, detail: { disagreeing: split, validButNotCurrent } });

  // LOOK-8: the statistics behind /results/stats are a pure function of the rows. Cheap check for every revision (same row count); for
  // revisions up to 50k rows the document is recomputed and compared. A READY revision whose statistics are not stored yet is not a
  // violation (they are built on first request), it is reported.
  const stored = await q(`select revision, candidates, stats from result_revision_stats where exam_id = $1 order by revision`);
  const wrongStats: number[] = [];
  for (const s of stored) {
    const rv = revs.find((r) => r.revision === s.revision);
    if (!rv || rv.status === 'STAGING' || s.candidates !== rv.actual) {
      wrongStats.push(s.revision);
      continue;
    }
    if (rv.actual <= 50_000 && canonicalJson(await computeStats(pool, examId, s.revision)) !== canonicalJson(s.stats)) wrongStats.push(s.revision);
  }
  const notBuiltYet = revs.filter((r) => r.status === 'READY' && !stored.some((s) => s.revision === r.revision)).map((r) => r.revision);
  checks.push({
    id: 'LOOK-8',
    name: 'result statistics equal a fresh computation from their revision rows',
    ok: wrongStats.length === 0,
    detail: { stored: stored.map((s) => s.revision), notBuiltYet, wrong: wrongStats },
  });

  return { service: 'lookup', checks };
}
