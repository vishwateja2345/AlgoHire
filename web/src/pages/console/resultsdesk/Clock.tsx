import { fmtCount, fmtDay, fmtHm, fmtHms, fmtStamp, splitMs } from '../../../lib/format';
import { Tag } from '../review/calm';
import { examNowMs, useExamNow } from '../deskkit/kit';
import { revState } from './types';
import type { Manifest, Pipeline } from './types';

const two = (n: number): string => String(n).padStart(2, '0');

/** "00:41:12", or "1 d 02:10:05" when it is more than a day away */
export function clockText(ms: number): string {
  const s = splitMs(Math.abs(ms));
  return `${s.d ? `${s.d} d ` : ''}${two(s.h)}:${two(s.m)}:${two(s.s)}`;
}

/** A countdown on the exam clock. After the minute it counts up and says so, in amber, because then something is late. */
export function Countdown({ to, overdueNote }: { to: string | number; overdueNote?: string }) {
  useExamNow(1000);
  const ms = new Date(to).getTime() - examNowMs();
  if (Number.isNaN(ms)) return <span className="muted">—</span>;
  const late = ms < 0;
  return (
    <span className={`rd-count ${late ? 'late' : ''}`} role="timer" aria-live="off">
      <span className="num">{late ? '+' : ''}{clockText(ms)}</span>
      <span className="rd-count-l">{late ? (overdueNote ?? 'past the announced minute') : 'to go'}</span>
    </span>
  );
}

/** The exam clock as a readout: the day over the time. */
export function ExamClockReadout() {
  useExamNow(1000);
  const now = examNowMs();
  return (
    <div className="rd-clock-now">
      <span className="rd-clock-day">{fmtDay(now)}</span>
      <span className="rd-clock-time num" role="timer" aria-label="Exam clock, Indian Standard Time" aria-live="off">
        {fmtHms(now)} <small>IST</small>
      </span>
    </div>
  );
}

/** The strip at the top of the desk: what time the system believes it is, what is scheduled next, and what is live. Three plain cells, hairlines between. */
export function ClockStrip({ pipeline, onOpenRevision }: { pipeline: Pipeline | undefined; onOpenRevision: (n: number) => void }) {
  const revs = pipeline?.revisions ?? [];
  const inFlight: Manifest | undefined = [...revs].reverse().find((r) => r.status === 'STAGING' || r.status === 'STAGED');
  const live = revs.find((r) => r.status === 'PUBLISHED');
  return (
    <section className="rd-strip" aria-label="Exam clock and publication schedule">
      <div className="rd-cell">
        <span className="rd-k">Exam clock</span>
        <ExamClockReadout />
        <span className="rd-s">Every time on this desk is on this clock.</span>
      </div>
      <div className="rd-cell">
        <span className="rd-k">Next publication</span>
        {inFlight ? (
          <>
            <span className="rd-big">
              <button type="button" className="linkbtn" onClick={() => onOpenRevision(inFlight.revision)}>
                Revision {inFlight.revision}
              </button>{' '}
              <Tag title={revState(inFlight).hint}>{revState(inFlight).label}</Tag>
            </span>
            <Countdown to={inFlight.publishAt} overdueNote={inFlight.lookupReady ? 'past its time: recording publication' : 'past its time: the public results page has not confirmed the list'} />
            <span className="rd-s">
              Goes live {fmtDay(inFlight.publishAt)}, {fmtHm(inFlight.publishAt)} IST, for everyone at once.
            </span>
          </>
        ) : (
          <>
            <span className="rd-big muted">Nothing scheduled</span>
            <span className="rd-s">{pipeline ? 'Stage a revision from the Publication tab once the gate is open.' : 'Reading the pipeline…'}</span>
          </>
        )}
      </div>
      <div className="rd-cell">
        <span className="rd-k">Live now</span>
        {live ? (
          <>
            <span className="rd-big">
              <button type="button" className="linkbtn" onClick={() => onOpenRevision(live.revision)}>
                Revision {live.revision}
              </button>
            </span>
            <span className="rd-s">
              Since {fmtStamp(live.publishedAt ?? live.publishAt)}
              <br />
              Key version {live.keyVersion}, specification {live.specVersion}, {fmtCount(live.count)} candidates
            </span>
          </>
        ) : (
          <>
            <span className="rd-big muted">No result is live</span>
            <span className="rd-s">Candidates see nothing until a revision is published.</span>
          </>
        )}
      </div>
    </section>
  );
}
