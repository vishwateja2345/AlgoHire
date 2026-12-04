/* What the dashboard reads: one query per service, each allowed to fail on its own. The model treats a missing answer as
   "could not read", never as "nothing there", so one service being down cannot make the page say something untrue. */
import { useMemo } from 'react';
import { useExam, useExamPath } from '../../lib/exam';
import { useResultsGate } from '../../lib/gate';
import { useApi } from '../../lib/hooks';
import { useInbox, useMyApplication, useMyCard, useMyPayments } from '../../lib/portal';
import type { KeyList, ObjectionsDoc } from './answer-key-model';
import { derive } from './home-model';
import type { Dash } from './home-model';
import { useExamClock, useOwnShift } from './kit';

export function usePortalDash() {
  const examQ = useExam();
  const ex = useExamPath();
  const now = useExamClock(15_000);
  const app = useMyApplication();
  const pay = useMyPayments(60_000);
  const card = useMyCard();
  const keys = useApi<KeyList>(ex('/keys/versions'), { pollMs: 60_000 });
  const objs = useApi<ObjectionsDoc>(ex('/objections/me'), { pollMs: 60_000 });
  const { gate } = useResultsGate();
  const inbox = useInbox();
  const own = useOwnShift(card.data, { objectionShift: objs.data?.objections[0]?.shift });

  const dash: Dash = useMemo(
    () => derive({ now, exam: examQ.exam, app: app.data, pay: pay.data, card: card.data, keys: keys.data, objs: objs.data, gate, own: own.shift }),
    [now, examQ.exam, app.data, pay.data, card.data, keys.data, objs.data, gate, own.shift],
  );
  return { dash, now, exam: examQ, app, inbox, own };
}
