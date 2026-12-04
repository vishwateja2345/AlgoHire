import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { fmtCount, fmtStamp } from '../../../lib/format';
import { Btn, LinkBtn, Panel } from '../../../ui/comp';
import { PanelError } from '../kit';
import { N } from '../deskkit/kit';
import { GateList } from '../review/calm';
import type { GateItem } from '../review/calm';
import { GATE_OF, blockersOf, plainBlocker } from './types';
import type { Blocker, GateKey, Pipeline, ScoringSummary } from './types';

/** what the scanning summary says about the sheets still open: the evidence behind "scanning is not complete" */
export interface ScanBrief {
  review?: { openByKind?: Record<string, number> };
  coverage?: { complete?: boolean; reasons?: string[] };
}

const byGate = (list: Blocker[], g: GateKey): Blocker[] => list.filter((b) => (GATE_OF[b.code] ?? 'other') === g);
const lines = (list: Blocker[]): ReactNode => (
  <ul className="dk-textlist">
    {list.map((b, i) => (
      <li key={`${b.code}-${i}`}>
        {plainBlocker(b)}
        {b.transient ? <span className="muted"> This may clear by itself.</span> : null}
      </li>
    ))}
  </ul>
);

export function buildGate(p: Pipeline, scoring: ScoringSummary | undefined, scan: ScanBrief | undefined, goto: (tab: 'scoring') => void): GateItem[] {
  const bl = blockersOf(p);
  const latest = p.keys.latest;
  const fin = p.keys.final;
  const rows: GateItem[] = [];

  /* 1. the final key */
  const k = byGate(bl, 'key');
  rows.push({
    key: 'key',
    ok: k.length === 0,
    title: k.length ? (fin === null ? 'Final key not set' : 'The final key is not the latest') : <>Key version <N>{fin}</N> is final and is the latest</>,
    evidence: k.length ? (
      <>
        {lines(k)}
        <p>Results are built only on the key that was finalised last. Finalise the latest version in Answer keys.</p>
      </>
    ) : undefined,
    action: k.length ? (
      <LinkBtn to="/console/keys" variant="outline" size="sm">
        Answer keys
      </LinkBtn>
    ) : undefined,
  });

  /* 2. scoring */
  const sc = byGate(bl, 'scoring');
  const run = scoring?.rescoreRuns.find((r) => r.keyVersion === (latest ?? -1));
  const partsLeft = run ? Math.max(0, run.chunksTotal - run.chunksDone) : 0;
  const pending = scoring?.pendingScoring ?? Number((bl.find((b) => b.code === 'PENDING_SCORING')?.detail as { pendingScoring?: number } | undefined)?.pendingScoring ?? 0);
  const eligible = scoring?.sheets?.eligible;
  rows.push({
    key: 'scoring',
    ok: sc.length === 0,
    title: sc.length
      ? run && run.state === 'RUNNING'
        ? `Scoring is not finished: ${fmtCount(partsLeft)} of ${fmtCount(run.chunksTotal)} batches of sheets still to do`
        : pending
          ? `Scoring is not finished: ${fmtCount(pending)} sheets have no score yet`
          : 'Scoring could not be confirmed'
      : latest === null || latest === undefined
        ? 'No sheet is waiting for a score'
        : eligible !== undefined
          ? <>All <N>{fmtCount(eligible)}</N> eligible sheets are scored against key version <N>{latest}</N></>
          : <>Every eligible sheet is scored against key version <N>{latest}</N></>,
    evidence: sc.length ? (
      <>
        {run ? (
          <p>
            Re-scoring for key version {run.keyVersion}: <N>{fmtCount(run.chunksDone)}</N> of <N>{fmtCount(run.chunksTotal)}</N> batches done
            {pending ? <>, <N>{fmtCount(pending)}</N> sheets still without a score</> : null}.
          </p>
        ) : null}
        {lines(sc)}
        <p>A key version is scored for every shift or not at all, so a revision never mixes keys.</p>
      </>
    ) : undefined,
    action: sc.length ? (
      <Btn variant="outline" size="sm" onClick={() => goto('scoring')}>
        Scoring
      </Btn>
    ) : undefined,
  });

  /* 3. scanning */
  const sn = byGate(bl, 'scanning');
  const open = scan?.review?.openByKind ?? {};
  const unresolved = Object.values(open).reduce((s, n) => s + (n ?? 0), 0);
  const reasons = ((sn.find((b) => b.code === 'SCANNING_INCOMPLETE')?.detail as { reasons?: string[] } | undefined)?.reasons ?? scan?.coverage?.reasons ?? []).filter(Boolean);
  rows.push({
    key: 'scanning',
    ok: sn.length === 0,
    title: sn.length ? (unresolved ? `${fmtCount(unresolved)} sheets unresolved in review` : sn.some((b) => b.code === 'SCANNING_UNREACHABLE') ? 'Scanning could not be checked' : 'Scanning is not complete') : 'Scanning is complete',
    evidence: sn.length ? (
      <>
        {reasons.length ? (
          <ul className="dk-textlist">
            {reasons.map((r) => (
              <li key={r}>{r}.</li>
            ))}
          </ul>
        ) : (
          lines(sn)
        )}
        <p>Scoring of the sheets already read never waits for these; the final normalisation and publication do.</p>
      </>
    ) : undefined,
    action: sn.length ? (
      <LinkBtn to="/console/scanning" variant="outline" size="sm">
        Review queue
      </LinkBtn>
    ) : undefined,
  });

  /* 4. the final normalisation */
  const nm = byGate(bl, 'norm');
  const chosen = p.normRuns.find((r) => r.normRunId === p.preflight.normRunId) ?? p.normRuns.find((r) => r.final);
  rows.push({
    key: 'norm',
    ok: nm.length === 0,
    title: nm.length
      ? nm.some((b) => b.code === 'NO_NORM_RUN')
        ? 'No final normalisation has been run'
        : nm.some((b) => b.code === 'NORM_RUN_STALE')
          ? 'The final normalisation is out of date'
          : nm.some((b) => b.code === 'NORM_RUN_NOT_FINAL')
            ? 'The latest normalisation is not a final one'
            : 'The final normalisation cannot be used yet'
      : 'The final normalisation matches the sheets scored now',
    evidence: nm.length ? (
      <>
        {lines(nm)}
        <p>It must be a final run, finished, on the final key, with the latest specification, from exactly the sheets scored now.</p>
      </>
    ) : chosen ? (
      <>
        Key version <N>{chosen.keyVersion}</N>, specification <N>{chosen.specVersion}</N>, <N>{fmtCount(chosen.eligible)}</N> candidates{chosen.completedAt ? <>, finished {fmtStamp(chosen.completedAt)}</> : null}.
      </>
    ) : (
      'Computed on the final key from exactly the sheets scored now.'
    ),
    action: nm.length ? (
      <Btn variant="outline" size="sm" onClick={() => goto('scoring')}>
        Normalisation
      </Btn>
    ) : undefined,
  });

  /* 5. marks and candidate details held for the result list */
  const mk = byGate(bl, 'marks');
  rows.push({
    key: 'marks',
    ok: mk.length === 0,
    title: mk.length ? (mk.some((b) => b.code === 'CANDIDATES_MISSING') ? 'Application details are missing for some candidates' : 'Not every mark has reached the result list yet') : 'Every mark and every candidate is in place',
    evidence: mk.length ? (
      lines(mk)
    ) : (
      <>
        <N>{fmtCount(p.inputs.marks)}</N> marks, <N>{fmtCount(p.inputs.candidates)}</N> candidates, <N>{fmtCount(p.inputs.posts)}</N> posts with <N>{fmtCount(p.inputs.vacancies)}</N> vacancies.
      </>
    ),
  });

  /* anything this desk has no sentence for */
  const other = byGate(bl, 'other');
  if (other.length) rows.push({ key: 'other', ok: false, title: 'Another check is blocking', evidence: lines(other) });
  return rows;
}

export function PublishGate({
  pipeline,
  error,
  onRetry,
  scoring,
  scan,
  goto,
}: {
  pipeline: Pipeline | undefined;
  error: unknown;
  onRetry: () => void;
  scoring: ScoringSummary | undefined;
  scan: ScanBrief | undefined;
  goto: (tab: 'scoring') => void;
}) {
  const rows = useMemo(() => (pipeline ? buildGate(pipeline, scoring, scan, goto) : null), [pipeline, scoring, scan, goto]);
  const bad = rows?.filter((r) => r.ok === false).length ?? 0;
  return (
    <Panel title="Publication gate" dense>
      {error && !pipeline ? (
        <PanelError error={error} onRetry={onRetry} service="Result publication" />
      ) : !rows ? (
        <div className="stack-sm" aria-hidden="true">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skel" style={{ height: 44 }} />
          ))}
        </div>
      ) : (
        <>
          <p className="dk-sub rd-lede">
            <b>{bad === 0 ? 'The gate is open: every check passes.' : `The gate is closed: ${fmtCount(bad)} ${bad === 1 ? 'check is' : 'checks are'} blocking.`}</b> A revision can be staged only when every line below passes. A figure that cannot be read counts as a blocker, never as a pass. The gate is checked again when the revision is staged.
          </p>
          <GateList items={rows} label="Publication gate checks" />
          {pipeline?.preflight.warnings.length ? (
            <ul className="dk-textlist" style={{ marginTop: 8 }}>
              {pipeline.preflight.warnings.map((w) => (
                <li key={w}>Note: {w}</li>
              ))}
            </ul>
          ) : null}
          {error ? <p className="dk-sub">Reconnecting; showing the last state we read.</p> : null}
        </>
      )}
    </Panel>
  );
}
