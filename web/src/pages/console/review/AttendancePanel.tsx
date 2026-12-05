import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../../lib/api';
import { fmtCount, fmtDur, fmtStamp } from '../../../lib/format';
import { Btn, Field, Panel } from '../../../ui/comp';
import { Consequences, DataTable, useConfirmed } from '../kit';
import type { Col } from '../kit';
import { Stamp, examNowMs } from '../deskkit/kit';
import { CentrePicker } from './CentrePicker';
import { Callout as Alert, More, Note, Outcome as ResultNote, Summary, Tag } from './calm';

/** one centre that matters: it reported late, out of order, or has not reported at all */
export interface CentreRow {
  centreId: string;
  entries: number;
  absent: number;
  batches: number;
  firstRecordedAt: string | null;
  lastRecordedAt: string | null;
  lastReceivedAt: string | null;
  outOfOrder: boolean;
}
export interface AttendanceSummary {
  attendance: {
    present: number;
    absent: number;
    /** optional: which centres have reported (not every deployment of the scanning figures lists them) */
    centres?: { expected: number; reported: number; late: number; outOfOrder: number; rows: CentreRow[] };
  };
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
const RESULT: Record<string, { label: string; tone?: 'warn' | 'bad' }> = {
  APPLIED: { label: 'Attendance changed' },
  UPDATED: { label: 'Time refreshed' },
  STALE: { label: 'Older than what is stored', tone: 'warn' },
  REJECTED: { label: 'Rejected', tone: 'bad' },
};

/** "SG26000123, absent, 2026-12-12 11:42" -> one entry; a time with no zone is read as IST, the board's clock. P and A are accepted for present and absent. */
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
      const word = (tok[1] ?? '').toUpperCase();
      const status = word === 'P' ? 'PRESENT' : word === 'A' ? 'ABSENT' : word;
      const when = tok.slice(2).join(' ');
      if (!/^[0-9A-Z-]{3,32}$/.test(rollNo)) return void problems.push(`Line ${i + 1}: “${line}” does not start with a roll number.`);
      if (status !== 'PRESENT' && status !== 'ABSENT') return void problems.push(`Line ${i + 1}: the second item must be present or absent.`);
      const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(when) ? `${when.replace(' ', 'T')}${when.length === 16 ? ':00' : ''}+05:30` : when;
      const t = Date.parse(iso);
      if (Number.isNaN(t)) return void problems.push(`Line ${i + 1}: the time “${when}” could not be read (write it like 2026-12-12 11:42, in IST).`);
      entries.push({ rollNo, status, recordedAt: new Date(t).toISOString() });
    });
  return { entries, problems };
}

const lateText = (ms: number): string => fmtDur(Math.round(ms / 1000));

export function AttendancePanel({ examId, summary, onReview, canApply }: { examId: string; summary: AttendanceSummary | undefined; onReview: () => void; canApply: boolean }) {
  const { run, busy } = useConfirmed();
  const [centre, setCentre] = useState('');
  const [text, setText] = useState('');
  const [log, setLog] = useState<Logged[]>([]);
  const [problems, setProblems] = useState<string[]>([]);

  const present = summary?.attendance.present ?? 0;
  const absent = summary?.attendance.absent ?? 0;
  const conflicts = summary?.review.openByKind.ABSENT_CONFLICT ?? 0;
  const centres = summary?.attendance.centres;

  const submit = async () => {
    const { entries, problems: p } = parse(text);
    setProblems(p);
    if (!centre) return setProblems(['Select an active exam centre.', ...p]);
    if (!entries.length) return setProblems(p.length ? p : ['Add at least one line.']);
    if (p.length) return;
    const earliest = Math.min(...entries.map((e) => Date.parse(e.recordedAt)));
    const flips = entries.filter((e) => e.status === 'ABSENT').length;
    const res = await run(
      {
        title: `Apply ${fmtCount(entries.length)} attendance entries for ${centre}?`,
        confirmLabel: 'Apply attendance',
        body: (
          <Consequences
            lead="Attendance is applied by the time the device recorded it, never by the order it arrived in."
            items={[
              'An entry older than what is already stored is ignored, so a late or repeated upload cannot overwrite a newer fact.',
              flips ? `${fmtCount(flips)} entr${flips === 1 ? 'y marks' : 'ies mark'} a candidate absent: if a sheet was already read for that roll number it is held back and not scored until someone decides.` : 'Entries that mark a candidate present release an “absent but uploaded” sheet by themselves.',
              'Roll numbers not seated at this centre are rejected, not applied.',
            ]}
          />
        ),
      },
      () => api<Outcome>(`/api/v1/exams/${encodeURIComponent(examId)}/attendance`, { method: 'POST', body: { centreId: centre, entries } }),
      { errorPrefix: 'Attendance was not applied' },
    );
    if (res.ok) {
      setLog((l) => [{ at: examNowMs(), outcome: res.value, lateBy: Math.max(0, examNowMs() - earliest) }, ...l].slice(0, 8));
      setText('');
    }
  };

  const last = log[0];
  const centreCols: Array<Col<CentreRow>> = [
    { key: 'c', header: 'Centre', cell: (c) => <b>{c.centreId}</b>, sort: (c) => c.centreId, nowrap: true },
    { key: 'e', header: 'Entries', cell: (c) => fmtCount(c.entries), sort: (c) => c.entries, align: 'right' },
    { key: 'a', header: 'Absent', cell: (c) => fmtCount(c.absent), sort: (c) => c.absent, align: 'right', hide: 'md' },
    { key: 'rec', header: 'Last recorded on the device', cell: (c) => <Stamp at={c.lastRecordedAt} />, sort: (c) => (c.lastRecordedAt ? Date.parse(c.lastRecordedAt) : null), nowrap: true },
    { key: 'got', header: 'Last arrived', csvOnly: true, sort: (c) => (c.lastReceivedAt ? Date.parse(c.lastReceivedAt) : null), csv: (c) => c.lastReceivedAt ?? '' },
    {
      key: 'late',
      header: 'Arrived',
      cell: (c) => {
        const ms = c.lastRecordedAt && c.lastReceivedAt ? Date.parse(c.lastReceivedAt) - Date.parse(c.lastRecordedAt) : 0;
        return (
          <span className="nowrap">
            {ms > 10 * 60_000 ? <Tag tone="warn">{lateText(ms)} late</Tag> : null} {c.outOfOrder ? <Tag>Out of order</Tag> : null}
            {ms <= 10 * 60_000 && !c.outOfOrder ? <span className="muted">on time</span> : null}
          </span>
        );
      },
      sort: (c) => (c.lastRecordedAt && c.lastReceivedAt ? Date.parse(c.lastReceivedAt) - Date.parse(c.lastRecordedAt) : 0),
    },
  ];

  return (
    <div className="dk-two wide-left">
      <div className="dk-stackp">
        <Panel title="Attendance" dense>
          {summary ? (
            <>
              <Summary
                label="Attendance"
                items={[
                  { key: 'present', label: 'Present', value: fmtCount(present) },
                  { key: 'absent', label: 'Absent', value: fmtCount(absent) },
                ]}
              />
              <ul className="dk-textlist" style={{ marginTop: 12 }}>
                <li>
                  <b className="num">{fmtCount(summary.coverage.presentWithoutSheet)}</b> present candidates have no sheet yet{summary.coverage.presentWithoutSheet ? ' (late uploads may still be arriving)' : ''}.
                </li>
                <li>
                  <b className="num">{fmtCount(summary.coverage.presentAwaitingRescan)}</b> present candidates are waiting for a new scan of a damaged or unreadable sheet.
                </li>
                <li>
                  <b className="num">{fmtCount(conflicts)}</b> sheets belong to a candidate marked absent: <b>held back, not scored</b>.{' '}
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
          <div style={{ marginTop: 10 }}>
            <Note>
              <b>Late and out-of-order arrivals end up the same.</b> A centre that was offline sends its attendance hours later, in any order. The latest <i>recorded</i> time wins for each roll number (ties: the later arrival), so the result is the same as if it had arrived on time. An “absent but uploaded” sheet is released by itself when the candidate is marked present again.
            </Note>
          </div>
        </Panel>

        {centres ? (
          <Panel title="Centres reporting" dense>
            <p className="scan-state" style={{ marginTop: 0 }}>
              <b>
                {fmtCount(centres.reported)} of {fmtCount(centres.expected)} centres have reported attendance.
              </b>{' '}
              {centres.expected - centres.reported > 0 ? `${fmtCount(centres.expected - centres.reported)} have not.` : 'Every centre has reported.'} {fmtCount(centres.late)} arrived more than 10 minutes after it was recorded and {fmtCount(centres.outOfOrder)} out of order; each converged to the same result as if it had arrived on time.
            </p>
            <DataTable
              label="Centres that reported late or out of order"
              rows={centres.rows}
              columns={centreCols}
              rowKey={(c) => c.centreId}
              pageSize={0}
              maxHeight={280}
              searchPlaceholder="Find a centre…"
              emptyTitle="Every centre reported on time and in order"
              csv="centres-reporting-late"
              footer={<span className="muted">Only centres that reported late or out of order are listed.</span>}
            />
          </Panel>
        ) : null}

        {last ? (
          <ResultNote tone={last.outcome.rejected ? 'warn' : 'ok'} title={`${last.outcome.centreId}: ${fmtCount(last.outcome.received)} entries received`}>
            {fmtCount(last.outcome.applied)} changed attendance, {fmtCount(last.outcome.updated)} refreshed a time, {fmtCount(last.outcome.stale)} were older than what is stored, {fmtCount(last.outcome.rejected)} were rejected.{' '}
            {last.outcome.sheetsReconciled ? `${fmtCount(last.outcome.sheetsReconciled)} sheet(s) were held back or released as a result.` : 'No sheet needed to be held back or released.'}
            {last.lateBy > 10 * 60_000 ? ` The earliest entry was recorded ${lateText(last.lateBy)} before it arrived.` : ''}
          </ResultNote>
        ) : null}
        {last && last.outcome.results.some((r) => r.result !== 'APPLIED') ? (
          <Panel title="Entries that changed nothing" dense>
            <DataTable
              label="Attendance entries that were not applied"
              rows={last.outcome.results.map((r, i) => ({ ...r, i })).filter((r) => r.result !== 'APPLIED')}
              columns={[
                { key: 'roll', header: 'Roll number', cell: (r) => <code>{r.rollNo}</code>, sort: (r) => r.rollNo },
                { key: 'res', header: 'Result', cell: (r) => <Tag tone={RESULT[r.result]?.tone}>{RESULT[r.result]?.label ?? r.result}</Tag>, sort: (r) => r.result },
                { key: 'why', header: 'Why', cell: (r) => (r.reason ? (REASON[r.reason] ?? r.reason.replace(/_/g, ' ').toLowerCase()) : 'only the time was refreshed'), sort: (r) => r.reason ?? '' },
              ]}
              rowKey={(r) => `${r.rollNo}:${r.i}`}
              pageSize={25}
              maxHeight={260}
            />
          </Panel>
        ) : null}
      </div>

      <Panel title="Apply a centre’s attendance" dense>
        <p className="muted" style={{ marginTop: 0 }}>
          At the exam centre, attendance is recorded at the door by scanning each admit card.{' '}
          <Link to={centre ? `/console/checkin?centre=${encodeURIComponent(centre)}` : '/console/checkin'}>Open exam-day check-in</Link>. Use this form for a centre that sends its attendance as a list.
        </p>
        {canApply ? (
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <CentrePicker examId={examId} value={centre} onChange={setCentre} />
            <Field label="One line per candidate" required hint="Roll number, present or absent, and the time the device recorded it (IST). For example: SG26000123, absent, 2026-12-12 11:42">
              <textarea value={text} onChange={(e) => setText(e.target.value)} rows={7} className="mono" spellCheck={false} placeholder={'SG26000123, absent, 2026-12-12 11:42\nSG26000124, present, 2026-12-12 09:41'} />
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
            <Btn type="submit" busy={busy}>
              Apply attendance
            </Btn>
          </form>
        ) : (
          <Note>Reviewers can see the counts here, but only scanning operations (or an administrator) may record attendance for a centre.</Note>
        )}
        {log.length > 1 ? (
          <div style={{ marginTop: 14 }}>
            <More summary={`Applied in this session (${log.length - 1} earlier)`}>
              <ul className="dk-textlist">
                {log.slice(1).map((l) => (
                  <li key={l.at}>
                    {fmtStamp(l.at)} · {l.outcome.centreId}: {fmtCount(l.outcome.applied)} changed, {fmtCount(l.outcome.stale)} older than stored, {fmtCount(l.outcome.rejected)} rejected
                  </li>
                ))}
              </ul>
            </More>
          </div>
        ) : null}
      </Panel>
    </div>
  );
}
