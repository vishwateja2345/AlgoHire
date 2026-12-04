import { describe, expect, it } from 'vitest';
import { chooseNormRun, evaluatePreflight } from '../../services/results/preflight';
import type { LocalFacts, PreflightFacts, Remote } from '../../services/results/preflight';

const healthyScoring = (over: Record<string, unknown> = {}): Remote => ({
  ok: true,
  body: {
    latestKeyVersion: 2,
    finalKeyVersion: 2,
    finalIsLatest: true,
    pendingScoring: 0,
    runs: { running: 0 },
    latestNormRun: { id: 'run-1', keyVersion: 2, specVersion: 1, final: true, inputDigest: 'dg', state: 'DONE', eligible: 100 },
    currentInputDigest: 'dg',
    upToDate: true,
    ...over,
  },
});
const healthyScanning = (over: Record<string, unknown> = {}): Remote => ({ ok: true, body: { complete: true, reasons: [], ...over } });
const healthyLocal = (over: Partial<LocalFacts> = {}): LocalFacts => ({
  keyState: { latestVersion: 2, finalVersion: 2 },
  normRun: { normRunId: 'run-1', keyVersion: 2, specVersion: 1, final: true, inputDigest: 'dg', eligible: 100 },
  marksReceived: 100,
  candidatesMissing: 0,
  candidatesMissingSample: [],
  rollMismatches: 0,
  postsCount: 6,
  ...over,
});
const run = (o: { requested?: string | null; scoring?: Remote; scanning?: Remote; local?: LocalFacts } = {}) =>
  evaluatePreflight({
    requestedNormRunId: o.requested ?? null,
    scoring: o.scoring ?? healthyScoring(),
    scanning: o.scanning ?? healthyScanning(),
    local: () => o.local ?? healthyLocal(),
  } satisfies PreflightFacts);
const codes = (r: ReturnType<typeof run>) => r.blockerDetails.map((b) => b.code);

describe('publication gate (pure evaluation)', () => {
  it('opens only when every condition holds, and chooses the latest run when none is requested', () => {
    const r = run();
    expect(r.ok).toBe(true);
    expect(r.blockers).toEqual([]);
    expect(r.normRunId).toBe('run-1');
    expect(r.warnings).toEqual([]);
  });

  it.each([
    ['no final key', healthyScoring({ finalKeyVersion: null, finalIsLatest: false }), 'NO_FINAL_KEY'],
    ['final key is not the latest', healthyScoring({ latestKeyVersion: 3, finalIsLatest: false }), 'FINAL_KEY_NOT_LATEST'],
    ['sheets still unscored', healthyScoring({ pendingScoring: 17 }), 'PENDING_SCORING'],
    ['pendingScoring missing (fail closed)', healthyScoring({ pendingScoring: undefined }), 'SCORING_COVERAGE_INVALID'],
    ['a re-score is still running', healthyScoring({ runs: { running: 1 } }), 'RESCORE_RUNNING'],
    ['no normalisation run', healthyScoring({ latestNormRun: null }), 'NO_NORM_RUN'],
    ['run not final', healthyScoring({ latestNormRun: { id: 'run-1', keyVersion: 2, specVersion: 1, final: false, inputDigest: 'dg', state: 'DONE', eligible: 100 } }), 'NORM_RUN_NOT_FINAL'],
    ['run not done', healthyScoring({ latestNormRun: { id: 'run-1', keyVersion: 2, specVersion: 1, final: true, inputDigest: 'dg', state: 'RUNNING', eligible: 100 } }), 'NORM_RUN_NOT_DONE'],
    ['run computed with an older key', healthyScoring({ latestNormRun: { id: 'run-1', keyVersion: 1, specVersion: 1, final: true, inputDigest: 'dg', state: 'DONE', eligible: 100 } }), 'NORM_RUN_WRONG_KEY'],
    ['stale input digest', healthyScoring({ currentInputDigest: 'something-else' }), 'NORM_RUN_STALE'],
    ['scoring says not up to date', healthyScoring({ upToDate: false }), 'NORM_RUN_STALE'],
  ])('scoring: %s => blocked with %s', (_name, scoring, code) => {
    const r = run({ scoring });
    expect(r.ok).toBe(false);
    expect(codes(r)).toContain(code);
    expect(r.blockers.some((b) => b.startsWith(`${code}: `))).toBe(true);
  });

  it('an explicitly requested run that is not the latest one is refused', () => {
    expect(codes(run({ requested: 'run-0' }))).toContain('NORM_RUN_NOT_LATEST');
    expect(run({ requested: 'run-1' }).ok).toBe(true);
  });

  describe('with scoring\'s latestFinalNormRun / finalRunCurrent (the real coverage shape)', () => {
    const final = { id: 'run-1', keyVersion: 2, specVersion: 1, final: true, inputDigest: 'dg', state: 'DONE', eligible: 100 };
    const provisional = { id: 'run-p', keyVersion: 2, specVersion: 2, final: false, inputDigest: 'other', state: 'DONE', eligible: 100 };

    it('a provisional run made AFTER the final one does not invalidate the final run: the publication still uses the final run', () => {
      const scoring = healthyScoring({ latestNormRun: provisional, latestFinalNormRun: final, upToDate: false, finalRunCurrent: true });
      const r = run({ scoring });
      expect(r.ok).toBe(true);
      expect(r.normRunId).toBe('run-1');
      expect(codes(run({ scoring, requested: 'run-p' }))).toContain('NORM_RUN_NOT_LATEST');
    });

    it('scoring saying the final run is not current (newer spec, changed sheets) blocks even when the digests happen to agree', () => {
      const r = run({ scoring: healthyScoring({ latestFinalNormRun: final, finalRunCurrent: false }) });
      expect(codes(r)).toEqual(['NORM_RUN_STALE']);
      expect(r.blockerDetails[0]!.detail).toMatchObject({ scoringSaysCurrent: false });
    });

    it('only provisional runs exist: nothing to publish', () => {
      const r = run({ scoring: healthyScoring({ latestNormRun: provisional, latestFinalNormRun: null, finalRunCurrent: false }) });
      expect(codes(r)).toContain('NORM_RUN_NOT_FINAL');
    });
  });

  it('fails CLOSED when scoring or scanning cannot be asked (transient: the job retries instead of giving up)', () => {
    const down: Remote = { ok: false, error: 'connect ECONNREFUSED' };
    const a = run({ scoring: down });
    expect(a.ok).toBe(false);
    expect(codes(a)).toContain('SCORING_UNREACHABLE');
    const b = run({ scanning: down });
    expect(b.ok).toBe(false);
    expect(codes(b)).toEqual(['SCANNING_UNREACHABLE']);
    expect(b.transientOnly).toBe(true);
    expect(run({ scoring: healthyScoring({ pendingScoring: 3 }), scanning: down }).transientOnly).toBe(false); // a hard blocker is not "wait and see"
  });

  it('scanning: anything but complete === true blocks, with its reasons', () => {
    const r = run({ scanning: healthyScanning({ complete: false, reasons: ['12 sheets await review', '3 flagged'] }) });
    expect(codes(r)).toEqual(['SCANNING_INCOMPLETE']);
    expect(r.blockers[0]).toContain('12 sheets await review');
    expect(codes(run({ scanning: { ok: true, body: {} } }))).toEqual(['SCANNING_COVERAGE_INVALID']);
    expect(codes(run({ scanning: { ok: true, body: { complete: 'yes' } } }))).toEqual(['SCANNING_COVERAGE_INVALID']);
  });

  it('this service must hold every mark and every candidate of the run', () => {
    expect(codes(run({ local: healthyLocal({ marksReceived: 99 }) }))).toEqual(['MARKS_INCOMPLETE']);
    expect(codes(run({ local: healthyLocal({ marksReceived: 101 }) }))).toEqual(['MARKS_INCOMPLETE']);
    expect(run({ local: healthyLocal({ marksReceived: 99 }) }).transientOnly).toBe(true); // pages may still be arriving
    expect(run({ local: healthyLocal({ marksReceived: 101 }) }).transientOnly).toBe(false); // more than announced never fixes itself
    const missing = run({ local: healthyLocal({ candidatesMissing: 4, candidatesMissingSample: ['a', 'b'] }) });
    expect(codes(missing)).toEqual(['CANDIDATES_MISSING']);
    expect(missing.blockerDetails[0]!.detail).toMatchObject({ count: 4, sample: ['a', 'b'] });
    expect(codes(run({ local: healthyLocal({ normRun: null }) }))).toEqual(['NORM_RUN_NOT_RECEIVED']);
    expect(codes(run({ local: healthyLocal({ rollMismatches: 2 }) }))).toEqual(['ROLL_MISMATCH']);
    expect(codes(run({ local: healthyLocal({ normRun: { normRunId: 'run-1', keyVersion: 2, specVersion: 1, final: true, inputDigest: 'dg', eligible: 0 }, marksReceived: 0 }), scoring: healthyScoring({ latestNormRun: { id: 'run-1', keyVersion: 2, specVersion: 1, final: true, inputDigest: 'dg', state: 'DONE', eligible: 0 } }) }))).toContain('NO_MARKS');
  });

  it('this service must have seen the final key as the latest one', () => {
    expect(codes(run({ local: healthyLocal({ keyState: { latestVersion: 2, finalVersion: null } }) }))).toEqual(['KEY_STATE_LAGGING']);
    expect(codes(run({ local: healthyLocal({ keyState: null }) }))).toEqual(['KEY_STATE_LAGGING']);
    expect(codes(run({ local: healthyLocal({ keyState: { latestVersion: 3, finalVersion: 2 } }) }))).toEqual(['KEY_STATE_LAGGING']);
  });

  it('missing posts are a warning, not a blocker (a rank list can be published without selections)', () => {
    const r = run({ local: healthyLocal({ postsCount: 0 }) });
    expect(r.ok).toBe(true);
    expect(r.warnings[0]).toMatch(/no posts/);
  });

  it('chooseNormRun: explicit choice wins, otherwise scoring latest, otherwise nothing', () => {
    expect(chooseNormRun('x', healthyScoring())).toBe('x');
    expect(chooseNormRun(null, healthyScoring())).toBe('run-1');
    expect(chooseNormRun(null, healthyScoring({ latestNormRun: { normRunId: 'alt' } }))).toBe('alt');
    expect(chooseNormRun(null, { ok: false, error: 'down' })).toBeNull();
    expect(chooseNormRun(null, healthyScoring({ latestNormRun: null }))).toBeNull();
  });
});
