import { useState } from 'react';
import { api } from '../../../lib/api';
import { fmtCount, fmtDay, fmtHm } from '../../../lib/format';
import { useApi } from '../../../lib/hooks';
import { Alert, Badge, Btn, Field, KV, Panel, Tabs } from '../../../ui/comp';
import { Consequences, DataTable, PanelError, ResultNote, ShortId, StatusTag, useCan, useConfirmed } from '../kit';
import type { Col } from '../kit';
import { RuleLine, Stamp, examNowMs } from '../deskkit/kit';
import { KeyGrid } from './KeyGrid';
import { KIND_TEXT, SHIFTS, entryText } from './types';
import type { Contested, DiffResp, KeyVersion, VersionDetail } from './types';

const short = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function VersionChips({ v, latest }: { v: KeyVersion; latest: boolean }) {
  return (
    <span className="ky-chips">
      <StatusTag status={v.status} tone={v.status === 'PROVISIONAL' ? 'warn' : 'info'} />
      {v.finalisedAt || v.final ? <Badge tone="ok" icon="lock">Final</Badge> : null}
      {v.forced ? <Badge tone="bad">Forced</Badge> : null}
      {latest ? <Badge tone="solid">Latest</Badge> : null}
    </span>
  );
}

export function VersionsPanel({
  path,
  versions,
  latest,
  contested,
  filedCount,
  onChanged,
}: {
  path: (suffix: string) => string | null;
  versions: KeyVersion[];
  latest: number | null;
  contested: Contested[] | undefined;
  filedCount: number | undefined;
  onChanged: () => void;
}) {
  const canEdit = useCan('key_expert');
  const [sel, setSel] = useState<number | null>(null);
  const selected = sel ?? latest ?? versions[versions.length - 1]?.version ?? null;
  const meta = versions.find((v) => v.version === selected) ?? null;
  const [view, setView] = useState<'key' | 'changes'>('key');
  const [shift, setShift] = useState(2);
  const [cmp, setCmp] = useState<number | 'base'>('base');
  const compareTo = meta ? (cmp === 'base' ? meta.basedOn : cmp) : null;
  const { run, busy } = useConfirmed();
  const [done, setDone] = useState<string | null>(null);

  const detail = useApi<VersionDetail>(selected ? path(`/keys/versions/${selected}`) : null);
  const against = useApi<VersionDetail>(compareTo && compareTo !== selected ? path(`/keys/versions/${compareTo}`) : null);
  const diff = useApi<DiffResp>(selected && compareTo && view === 'changes' ? path(`/keys/versions/${selected}/diff?from=${compareTo}`) : null);

  const cols: Array<Col<KeyVersion>> = [
    { key: 'v', header: 'Version', cell: (v) => <b>Version {v.version}</b>, sort: (v) => v.version, nowrap: true },
    { key: 'st', header: 'Status', cell: (v) => <VersionChips v={v} latest={v.version === latest} />, sort: (v) => v.status },
    { key: 'based', header: 'Built on', cell: (v) => (v.basedOn ? `Version ${v.basedOn}` : <span className="muted">first key</span>), sort: (v) => v.basedOn ?? 0, nowrap: true, hide: 'md' },
    { key: 'ch', header: 'Changes', cell: (v) => (v.changeCount ? fmtCount(v.changeCount) : <span className="muted">—</span>), sort: (v) => v.changeCount ?? 0, align: 'right' },
    { key: 'pub', header: 'Published', cell: (v) => <Stamp at={v.publishedAt} />, sort: (v) => Date.parse(v.publishedAt), nowrap: true },
    {
      key: 'dl',
      header: 'Objections until',
      cell: (v) => (v.objectionDeadline ? (Date.parse(v.objectionDeadline) < examNowMs() ? <span className="muted">closed</span> : <Stamp at={v.objectionDeadline} />) : <span className="muted">—</span>),
      sort: (v) => (v.objectionDeadline ? Date.parse(v.objectionDeadline) : null),
      nowrap: true,
      hide: 'lg',
    },
    { key: 'fin', header: 'Finalised', cell: (v) => (v.finalisedAt ? <Stamp at={v.finalisedAt} /> : <span className="muted">not final</span>), sort: (v) => (v.finalisedAt ? Date.parse(v.finalisedAt) : null), nowrap: true, hide: 'lg' },
    { key: 'why', header: 'Reason', cell: (v) => <span title={v.reason}>{short(v.reason, 64)}</span>, sort: (v) => v.reason, hide: 'md' },
  ];

  const finalise = async () => {
    if (!meta) return;
    const res = await run(
      {
        title: `Finalise version ${meta.version}?`,
        confirmLabel: `Finalise version ${meta.version}`,
        tone: 'danger',
        body: (
          <Consequences
            lead={`You are declaring version ${meta.version} the key that results are published against.`}
            items={[
              <>
                Objections still filed{filedCount !== undefined ? <> (<b>{fmtCount(filedCount)}</b> now)</> : ''} are decided at once by the rule: upheld only if the question’s key entry differs from the version it was filed against, otherwise rejected. Each upheld one is refunded once.
              </>,
              'Only the latest version can be finalised. Scoring and the results desk will insist on this version, and on every sheet being scored against it.',
              'It cannot be undone. Changing the key afterwards means publishing a new version with an explicit “force” and a reason; the finalisation stays on record and any result built on it becomes stale.',
            ]}
          />
        ),
        input: { label: 'Type the version number to confirm', required: true, placeholder: String(meta.version), hint: 'Finalising is the last step before results can be built.' },
      },
      async (typed) => {
        if (typed.trim() !== String(meta.version)) throw new Error(`Type ${meta.version} to confirm.`);
        return api<{ decisions: { decided: number; upheld: number; rejected: number } | null; alreadyFinal: boolean }>(path(`/keys/versions/${meta.version}/finalise`)!, { method: 'POST', body: {} });
      },
      { errorPrefix: 'Could not finalise' },
    );
    if (res.ok) {
      const d = res.value.decisions;
      setDone(
        res.value.alreadyFinal
          ? `Version ${meta.version} was already final.`
          : `Version ${meta.version} is final. ${d && d.decided ? `${fmtCount(d.decided)} objections were decided: ${fmtCount(d.upheld)} upheld, ${fmtCount(d.rejected)} rejected.` : 'No filed objection was waiting for a decision.'}`,
      );
      onChanged();
    }
  };

  const base = against.data?.shifts?.[String(shift)];
  const answers = detail.data?.shifts?.[String(shift)];
  const all = diff.data?.changes ?? [];
  const objOf = (s: number, q: number) => contested?.find((c) => c.shift === s && c.q === q);

  return (
    <div className="dk-stackp">
      <Panel title="Key versions" icon="key" dense>
        <DataTable
          label="Answer key versions"
          rows={[...versions].reverse()}
          columns={cols}
          rowKey={(v) => String(v.version)}
          pageSize={0}
          maxHeight={300}
          onRowClick={(v) => {
            setSel(v.version);
            setCmp('base');
            setDone(null);
          }}
          selectedKey={selected ? String(selected) : null}
          emptyTitle="No answer key has been published yet"
          empty={<Alert tone="info" title="No key yet">The provisional key is published once, for every shift, by an administrator (or by uploading the full key). After that, revisions are published from the Publish tab.</Alert>}
          footer={
            <span className="muted">
              <b>Provisional</b>: the first key, open to objections. <b>Revised</b>: a later version, built on the one before it. <b>Final</b>: results are published against it; changing it afterwards needs a forced new version with a reason. Every version covers all three shifts.
            </span>
          }
        />
      </Panel>

      {done ? <ResultNote title="Finalised" onClose={() => setDone(null)}>{done}</ResultNote> : null}

      {meta ? (
        <Panel
          title={`Version ${meta.version}`}
          icon="file-text"
          actions={
            canEdit && meta.version === latest && !meta.finalisedAt ? (
              <Btn variant="danger" size="sm" icon="lock" busy={busy} onClick={() => void finalise()}>
                Finalise this version
              </Btn>
            ) : null
          }
        >
          <div className="ky-meta">
            <KV
              items={[
                ['Status', <VersionChips key="s" v={meta} latest={meta.version === latest} />],
                ['Built on', meta.basedOn ? `Version ${meta.basedOn}` : 'First key'],
                ['Published', <Stamp key="p" at={meta.publishedAt} inline />],
                ['Finalised', meta.finalisedAt ? <Stamp key="f" at={meta.finalisedAt} inline /> : 'Not final'],
                ['Objections until', meta.objectionDeadline ? `${fmtDay(meta.objectionDeadline)}, ${fmtHm(meta.objectionDeadline)} IST` : 'No open window'],
                ['By', meta.createdBy ? <ShortId key="b" id={meta.createdBy} label="user id" /> : '—'],
              ]}
            />
            <div>
              <p className="dk-h">Reason on record</p>
              <p style={{ margin: 0 }}>{meta.reason}</p>
              {meta.forced ? (
                <RuleLine tone="warn" icon="alert">
                  <b>Forced version.</b> The version before it was already final. Its finalisation stays on record; results built on it are stale until normalisation is run again on this one.
                </RuleLine>
              ) : null}
            </div>
          </div>

          <div className="ky-viewbar">
            <Tabs
              label="What to show"
              value={view}
              onChange={setView}
              tabs={[
                { id: 'key', label: 'The key' },
                { id: 'changes', label: 'What changed', count: meta.changeCount },
              ]}
            />
            <Field label="Compare with" className="ky-cmp">
              <select value={cmp === 'base' ? 'base' : String(cmp)} onChange={(e) => setCmp(e.target.value === 'base' ? 'base' : Number(e.target.value))}>
                <option value="base">{meta.basedOn ? `Version ${meta.basedOn} (what it was built on)` : 'Nothing (first key)'}</option>
                {versions
                  .filter((v) => v.version < meta.version && v.version !== meta.basedOn)
                  .map((v) => (
                    <option key={v.version} value={v.version}>
                      Version {v.version}
                    </option>
                  ))}
              </select>
            </Field>
          </div>

          {view === 'key' ? (
            <>
              <Tabs label="Shift" value={String(shift)} onChange={(v) => setShift(Number(v))} tabs={SHIFTS.map((s) => ({ id: String(s), label: `Shift ${s}` }))} />
              {detail.error && !detail.data ? <PanelError error={detail.error} service="Keys" /> : null}
              {answers ? <KeyGrid answers={answers} base={base} label={`Answer key of shift ${shift}, version ${meta.version}`} /> : !detail.error ? <div className="skel" style={{ height: 240 }} /> : null}
            </>
          ) : !compareTo ? (
            <Alert tone="info">Version {meta.version} is the first key, so there is nothing to compare it with. Pick an earlier version above once more than one exists.</Alert>
          ) : (
            <>
              {diff.error && !diff.data ? <PanelError error={diff.error} service="Keys" /> : null}
              {diff.data ? (
                <>
                  <p className="dk-sub" style={{ marginBottom: 8 }}>
                    <b>{fmtCount(all.length)}</b> entries differ between version {compareTo} and version {meta.version}, across {new Set(all.map((c) => c.shift)).size || 0} of 3 shifts. A key version always carries all shifts together.
                  </p>
                  <DataTable
                    label={`Changes from version ${compareTo} to version ${meta.version}`}
                    rows={all}
                    columns={[
                      { key: 'shift', header: 'Shift', cell: (c) => `Shift ${c.shift}`, sort: (c) => c.shift, nowrap: true },
                      { key: 'q', header: 'Question', cell: (c) => <b>Q{c.q}</b>, sort: (c) => c.q, nowrap: true },
                      { key: 'kind', header: 'What changed', cell: (c) => KIND_TEXT[c.kind ?? ''] ?? 'Changed', sort: (c) => c.kind ?? '' },
                      { key: 'before', header: 'Was', cell: (c) => <code>{entryText(c.before)}</code>, sort: (c) => c.before, nowrap: true },
                      { key: 'after', header: 'Now', cell: (c) => <code><b>{entryText(c.after)}</b></code>, sort: (c) => c.after, nowrap: true },
                      {
                        key: 'obj',
                        header: 'Objections on it',
                        title: 'From the objection summary (the 50 most contested questions)',
                        cell: (c) => {
                          const o = objOf(c.shift, c.q);
                          return o ? (
                            <span title={`${o.filed} filed, ${o.upheld} upheld, ${o.rejected} rejected, ${o.awaitingPayment} awaiting payment`}>
                              <b className="num">{fmtCount(o.total)}</b>
                            </span>
                          ) : (
                            <span className="muted" title="Not among the 50 most contested questions">
                              —
                            </span>
                          );
                        },
                        sort: (c) => objOf(c.shift, c.q)?.total ?? 0,
                        align: 'right',
                      },
                    ]}
                    rowKey={(c) => `${c.shift}:${c.q}`}
                    pageSize={0}
                    maxHeight={320}
                    csv={`key-changes-v${compareTo}-v${meta.version}`}
                    footer={<span className="muted">Rule: an objection is upheld exactly when its question appears in this table for the version it is decided against.</span>}
                  />
                </>
              ) : !diff.error ? (
                <div className="skel" style={{ height: 120 }} />
              ) : null}
            </>
          )}
        </Panel>
      ) : null}
    </div>
  );
}
