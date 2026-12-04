import { useMemo } from 'react';
import { fmtCount, fmtDur } from '../../../lib/format';
import { Alert, Btn, Empty } from '../../../ui/comp';
import { Icon } from '../../../ui/Icon';
import { PanelError } from '../kit';
import { useExamNow } from '../deskkit/kit';
import { KINDS, KIND_META, holderLabel } from './types';
import type { ReviewItem, ReviewKind } from './types';

/** items older than this are marked: a desk target for the people working the queue, not something the service enforces */
export const SLA_HOURS = 4;

const age = (now: number, at: string): number => Math.max(0, Math.round((now - Date.parse(at)) / 1000));
const ageText = (s: number): string => (s < 60 ? 'under a minute' : fmtDur(s));

export function QueueList({
  items,
  counts,
  kind,
  onKind,
  selectedId,
  onSelect,
  me,
  error,
  onRetry,
  truncated,
  mode,
  onMode,
}: {
  items: ReviewItem[] | undefined;
  counts: Partial<Record<ReviewKind, number>> | null;
  kind: ReviewKind | 'ALL';
  onKind: (k: ReviewKind | 'ALL') => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  me: string | undefined;
  error: unknown;
  onRetry: () => void;
  truncated: boolean;
  mode: 'UNRESOLVED' | 'RESOLVED';
  onMode: (m: 'UNRESOLVED' | 'RESOLVED') => void;
}) {
  const now = useExamNow(15_000);
  const shown = useMemo(() => (items ?? []).filter((i) => kind === 'ALL' || i.kind === kind), [items, kind]);
  const total = counts ? KINDS.reduce((s, k) => s + (counts[k] ?? 0), 0) : (items?.length ?? 0);
  const waiting = (items ?? []).filter((i) => i.state === 'OPEN');
  const oldest = waiting.length ? Math.max(...waiting.map((i) => age(now, i.createdAt))) : null;
  const countOf = (k: ReviewKind) => counts?.[k] ?? (items ?? []).filter((i) => i.kind === k).length;

  return (
    <section className="wb-queue" aria-label="Review queue">
      <div className="wb-seg" role="group" aria-label="Which items">
        <button type="button" aria-pressed={mode === 'UNRESOLVED'} onClick={() => onMode('UNRESOLVED')}>
          Unresolved
        </button>
        <button type="button" aria-pressed={mode === 'RESOLVED'} onClick={() => onMode('RESOLVED')}>
          Resolved
        </button>
      </div>

      {mode === 'UNRESOLVED' ? (
        <>
          <ul className="dk-chips" aria-label="Filter by kind">
            <li>
              <button type="button" className={`dk-chip ${total === 0 ? 'zero' : ''}`} aria-pressed={kind === 'ALL'} onClick={() => onKind('ALL')}>
                All <b>{fmtCount(total)}</b>
              </button>
            </li>
            {KINDS.map((k) => (
              <li key={k}>
                <button type="button" className={`dk-chip ${countOf(k) === 0 ? 'zero' : ''}`} aria-pressed={kind === k} onClick={() => onKind(k)} title={KIND_META[k].what}>
                  {KIND_META[k].label} <b>{fmtCount(countOf(k))}</b>
                </button>
              </li>
            ))}
          </ul>
          <p className="wb-sla" aria-live="polite">
            {oldest !== null ? (
              <>
                Oldest waiting <b className={oldest > SLA_HOURS * 3600 ? 'over' : ''}>{ageText(oldest)}</b>
              </>
            ) : items ? (
              'Nothing is waiting.'
            ) : (
              ' '
            )}
          </p>
        </>
      ) : (
        <p className="wb-sla">The most recent decisions, with who made them. Open one to see exactly what was decided.</p>
      )}

      {error && !items ? (
        <PanelError error={error} onRetry={onRetry} service="Scanning" />
      ) : !items ? (
        <div className="stack-sm" aria-hidden="true">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="skel" style={{ height: 46 }} />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <Empty icon="check-circle" title={mode === 'RESOLVED' ? 'Nothing resolved yet' : kind === 'ALL' ? 'The review queue is empty' : `No ${KIND_META[kind].label.toLowerCase()} items`}>
          {mode === 'RESOLVED' ? 'Decisions appear here as soon as they are made.' : 'New items appear here as sheets are read. This list refreshes by itself.'}
        </Empty>
      ) : (
        <ul className="wb-list" role="listbox" aria-label={mode === 'RESOLVED' ? 'Resolved items' : 'Items to review'}>
          {shown.map((it) => {
            const sel = it.id === selectedId;
            const secs = age(now, it.createdAt);
            const mine = it.claimedBy === me;
            const live = it.state === 'CLAIMED' && !!it.claimExpiresAt && Date.parse(it.claimExpiresAt) > now;
            const left = live && it.claimExpiresAt ? Math.round((Date.parse(it.claimExpiresAt) - now) / 1000) : 0;
            const m = KIND_META[it.kind];
            return (
              <li key={it.id} role="option" aria-selected={sel}>
                <button type="button" className={`wb-item ${sel ? 'sel' : ''} ${live && !mine ? 'held' : ''}`} onClick={() => onSelect(it.id)}>
                  <span className="r1">
                    <code className="roll">{it.rollNo}</code>
                    <span className={`wb-tag ${m.tone}`}>{m.tag}</span>
                  </span>
                  <span className="r2">
                    {mode === 'RESOLVED' ? (
                      <>
                        <Icon name="check-circle" size={13} /> Resolved {it.resolvedAt ? `${ageText(age(now, it.resolvedAt))} ago` : ''} {it.resolvedBy === me ? 'by you' : ''}
                      </>
                    ) : live ? (
                      <>
                        <Icon name="user" size={13} /> In progress · {mine ? 'yours' : holderLabel(it, me)} · {left >= 60 ? `${Math.round(left / 60)} min left` : `${left} s left`}
                      </>
                    ) : (
                      <>
                        <Icon name="hourglass" size={13} /> Waiting <span className={`age ${secs > SLA_HOURS * 3600 ? 'over' : ''}`}>{ageText(secs)}</span>
                      </>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {truncated ? <Alert tone="info">Showing the oldest {fmtCount(items?.length ?? 0)} items. Resolve some and the next ones appear.</Alert> : null}
      {error && items ? (
        <p className="wb-sla">
          Reconnecting; showing the last list we read.{' '}
          <Btn size="sm" variant="ghost" icon="refresh" onClick={onRetry}>
            Retry
          </Btn>
        </p>
      ) : null}
      <p className="wb-legend">
        <b>Waiting</b>: nobody holds it. <b>In progress</b>: claimed for 10 minutes on the exam clock; the claim lapses by itself, so a closed tab never strands a sheet. Ages turn amber after {SLA_HOURS} hours (a desk target, not enforced by the service).
      </p>
    </section>
  );
}
