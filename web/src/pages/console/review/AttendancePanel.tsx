import { useState } from 'react';
import { api } from '../../../lib/api';
import { fmtCount, fmtDur, fmtStamp } from '../../../lib/format';
import { Alert, Btn, Field, Panel } from '../../../ui/comp';
import { Consequences, DataTable, ResultNote, SegBar, StatusTag, useConfirmed } from '../kit';
import { RuleLine, examNowMs } from '../deskkit/kit';

export interface AttendanceSummary {
  attendance: { present: number; absent: number };
  coverage: { presentWithoutSheet: number; presentAwaitingRescan: number; flaggedOpen: number; readPending: number };
  review: { openByKind: Record<string, number> };
}

interface Outcome {
  centreId: string;
  received: number;
  applied: number;
  updated: number;
  stale: number;
  rejected: number;
  sheetsReconciled: number;
  results: Array<{ rollNo: string; result: 'APPLIED' | 'UPDATED' | 'STALE' | 'REJECTED'; reason?: string }>;
}
interface Logged {
  at: number;
  outcome: Outcome;
  /** how long after the earliest device time the batch arrived */
  lateBy: number;
}

const REASON: Record<string, string> = {
  OLDER_THAN_STORED: 'a newer record for this roll number is already stored',
  SUPERSEDED_IN_BATCH: 'a later entry for the same roll number is in this batch',
  NOT_SEATED_AT_THIS_CENTRE: 'this roll number is seated at another centre',
  UNKNOWN_ROLL: 'no such roll number',
  SEAT_RELEASED: 'the seat was released',
  INVALID_RECORDED_AT: 'the recorded time could not be read',
};
const TONE: Record<string, 'ok' | 'info' | 'warn' | 'bad'> = { APPLIED: 'ok', UPDATED: 'info', STALE: 'warn', REJECTED: 'bad' };

/** "SG26000123, ABSENT, 2026-12-12 11:42" -> one entry; a time with no zone is read as IST, the board's clock */
function parse(text: string): { entries: Array<{ rollNo: string; status: 'PRESENT' | 'ABSENT'; recordedAt: string }>; problems: string[] } {
  const entries: Array<{ rollNo: string; status: 'PRESENT' | 'ABSENT'; recordedAt: string }> = [];
  const problems: string[] = [];
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .forEach((line, i) => {
      const tok = line.replace(/[,\t]+/g, ' ').split(/\s+/).filter(Boolean);
      const rollNo = (tok[0] ?? '').toUpperCase();
      const status = (tok[1] ?? '').toUpperCase();
      const when = tok.slice(2).join(' ');
      if (!/^[0-9A-Z-]{3,32}$/.test(rollNo)) return void problems.push(`Line ${i + 1}: “${line}” does not start with a roll number.`);
      if (status !== 'PRESENT' && status !== 'ABSENT') return void problems.push(`Line ${i + 1}: the second item must be PRESENT or ABSENT.`);
      const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(when) ? `${when.replace(' ', 'T')}${when.length === 16 ? ':00' : ''}+05:30` : when;
      const t = Date.parse(iso);
      if (Number.isNaN(t)) return void problems.push(`Line ${i + 1}: the time “${when}” could not be read (use 2026-12-12 11:42 for IST).`);
      entries.push({ rollNo, status, recordedAt: new Date(t).toISOString() });
    });
  return { entries, problems };
}

export function AttendancePanel({ examId, summary, onReview, canApply }: { examId: string; summary: AttendanceSummary | undefined; onReview: () => void; canApply: boolean }) {
  const { run, busy } = useConfirmed();
  const [centre, setCentre] = useState('');
  const [text, setText] = useState('');
  const [log, setLog] = useState<Logged[]>([]);
  const [problems, setProblems] = useState<string[]>([]);

  const present = summary?.attendance.present ?? 0;
  const absent = summary?.attendance.absent ?? 0;
  const conflicts = summary?.review.openByKind.ABSENT_CONFLICT ?? 0;

  const submit = async () => {
    const { entries, problems: p } = parse(text);
    setProblems(p);
    if (!centre.trim()) return setProblems(['Enter the centre id, for example C-014.', ...p]);
    if (!entries.length) return setProblems(p.length ? p : ['Add at least one line.']);
    if (p.length) return;
    const earliest = Math.min(...entries.map((e) => Date.parse(e.recordedAt)));
    const flips = entries.filter((e) => e.status === 'ABSENT').length;
    const res = await run(
      {
        title: `Apply ${fmtCount(entries.length)} attendance entries for ${centre.trim().toUpperCase()}?`,
        confirmLabel: 'Apply attendance',
        body: (
          <Consequences
            lead="Attendance is applied by the time the device recorded it, never by arrival order."
            items={[
              'An entry older than what is already stored is ignored (stale), so a late or repeated upload cannot overwrite a newer fact.',
              flips ? `${fmtCount(flips)} entr${flips === 1 ? 'y marks' : 'ies mark'} a candidate ABSENT: if a sheet was already read for that roll number it is flagged and not scored until someone decides.` : 'Entries that mark a candidate PRESENT clear an absent-but-uploaded flag by themselves.',
              'Roll numbers not seated at this centre are rejected, not applied.',
            ]}
          />
        ),
      },
      () => api<Outcome>(`/api/v1/exams/${encodeURIComponent(examId)}/attendance`, { method: 'POST', body: { centreId: centre.trim().toUpperCase(), entries } }),
      { errorPrefix: 'Attendance was not applied' },
    );
    if (res.ok) {
      setLog((l) => [{ at: examNowMs(), outcome: res.value, lateBy: Math.max(0, examNowMs() - earliest) }, ...l].slice(0, 8));
      setText('');
    }
  };

  const last = log[0];
  return (
    <div className="dk-two wide-left">
      <div className="dk-stackp">
        <Panel title="Attendance as the scanning service holds it" icon="users" dense>
          {summary ? (
            <>
              <SegBar
                label="Attendance"
                parts={[
                  { key: 'present', label: 'Present', value: present, tone: 'ok' },
                  { key: 'absent', label: 'Absent', value: absent, tone: 'mute' },
                ]}
              />
              <ul className="dk-textlist" style={{ marginTop: 12 }}>
                <li>
                  <b className="num">{fmtCount(summary.coverage.presentWithoutSheet)}</b> present candidates have no sheet yet{summary.coverage.presentWithoutSheet ? ' (late uploads still arriving)' : ''}.
                </li>
                <li>
                  <b className="num">{fmtCount(summary.coverage.presentAwaitingRescan)}</b> present candidates are waiting for a re-scan of a corrupt or unreadable sheet.
                </li>
                <li>
                  <b className="num">{fmtCount(conflicts)}</b> sheets belong to a candidate marked absent: <b>flagged, not scored</b>.{' '}
                  {conflicts ? (
                    <button type="button" className="linkbtn" onClick={onReview}>
                      Decide them in the review queue
                    </button>
                  ) : null}
                </li>
              </ul>
            </>
          ) : (
            <div className="skel" style={{ height: 70 }} />
          )}
          <RuleLine icon="clock">
            <b>Late and out-of-order arrivals converge.</b> A centre that was offline sends its attendance hours later, in any order. The latest <i>recorded</i> time wins for each roll number (ties: the later arrival), so the result is the same as if it had arrived on time. An absent-but-uploaded flag clears itself when the candidate is marked present again.
          </RuleLine>
        </Panel>

        {last ? (
          <ResultNote tone={last.outcome.rejected ? 'warn' : 'ok'} title={`${last.outcome.centreId}: ${fmtCount(last.outcome.received)} entries received`}>
            {fmtCount(last.outcome.applied)} changed attendance, {fmtCount(last.outcome.updated)} refreshed a timestamp, {fmtCount(last.outcome.stale)} were stale (older than what is stored), {fmtCount(last.outcome.rejected)} rejected.{' '}
            {last.outcome.sheetsReconciled ? `${fmtCount(last.outcome.sheetsReconciled)} sheet(s) were flagged or cleared as a result.` : 'No sheet needed flagging or clearing.'}
            {last.lateBy > 10 * 60_000 ? ` The earliest entry was recorded ${fmtDur(Math.round(last.lateBy / 1000))} before it arrived.` : ''}
          </ResultNote>
        ) : null}
        {last && last.outcome.results.some((r) => r.result !== 'APPLIED') ? (
          <Panel title="Entries that did not change anything" dense>
            <DataTable
              label="Attendance entries that were not applied"
              rows={last.outcome.results.map((r, i) => ({ ...r, i })).filter((r) => r.result !== 'APPLIED')}
              columns={[
                { key: 'roll', header: 'Roll number', cell: (r) => <code>{r.rollNo}</code>, sort: (r) => r.rollNo },
                { key: 'res', header: 'Result', cell: (r) => <StatusTag status={r.result} tone={TONE[r.result]} />, sort: (r) => r.result },
                { key: 'why', header: 'Why', cell: (r) => (r.reason ? (REASON[r.reason] ?? r.reason.replace(/_/g, ' ').toLowerCase()) : 'only the timestamp was refreshed'), sort: (r) => r.reason ?? '' },
              ]}
              rowKey={(r) => `${r.rollNo}:${r.i}`}
              pageSize={25}
              maxHeight={260}
            />
          </Panel>
        ) : null}
      </div>

      <Panel title="Apply a centre’s attendance (late, repeated or from paper)" icon="clipboard" dense>
        {canApply ? (
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <Field label="Centre id" required>
              <input value={centre} onChange={(e) => setCentre(e.target.value)} placeholder="C-014" className="mono" />
            </Field>
            <Field label="One line per candidate" required hint="Roll number, PRESENT or ABSENT, and the time the device recorded it (IST). Example: SG26000123, ABSENT, 2026-12-12 11:42">
              <textarea value={text} onChange={(e) => setText(e.target.value)} rows={7} className="mono" spellCheck={false} placeholder={'SG26000123, ABSENT, 2026-12-12 11:42\nSG26000124, PRESENT, 2026-12-12 09:41'} />
            </Field>
            {problems.length ? (
              <Alert tone="bad" title="Check these lines">
                <ul className="dk-textlist">
                  {problems.slice(0, 6).map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              </Alert>
            ) : null}
            <Btn type="submit" icon="check" busy={busy}>
              Apply attendance
            </Btn>
          </form>
        ) : (
          <Alert tone="info" icon="lock" title="Applying attendance is for scanning operations">
            Reviewers can see the counts here, but only scanning operations (or an administrator) may record attendance for a centre.
          </Alert>
        )}
        {log.length > 1 ? (
          <div style={{ marginTop: 14 }}>
            <p className="dk-h">Applied in this session</p>
            <ul className="dk-textlist">
              {log.slice(1).map((l) => (
                <li key={l.at}>
                  {fmtStamp(l.at)} · {l.outcome.centreId}: {fmtCount(l.outcome.applied)} changed, {fmtCount(l.outcome.stale)} stale, {fmtCount(l.outcome.rejected)} rejected
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Panel>
    </div>
  );
}
