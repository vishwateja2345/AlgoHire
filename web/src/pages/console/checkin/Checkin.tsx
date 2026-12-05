import { useSearchParams } from 'react-router-dom';
import { useExam } from '../../../lib/exam';
import { useDocTitle } from '../../../lib/hooks';
import { useSession } from '../../../lib/session';
import { Alert, Panel } from '../../../ui/comp';
import { ConsoleHead } from '../../../ui/shell';
import { ExamGate } from '../kit';
import { CentrePicker } from '../review/CentrePicker';
import Desk from './Desk';
import './checkin.css';

/** The door of an exam centre on the day: a centre account opens straight onto its own centre; the operations desks choose one first. */
export default function Checkin() {
  useDocTitle('Exam-day check-in');
  const { session } = useSession();
  const { examId, exam } = useExam();
  const [params, setParams] = useSearchParams();
  const isCentre = session?.role === 'centre';
  const own = isCentre ? session?.centreId ?? '' : '';
  const chosen = own || params.get('centre') || '';
  const choose = (id: string): void =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id) next.set('centre', id);
        else next.delete('centre');
        next.delete('tab');
        return next;
      },
      { replace: true },
    );

  return (
    <div className="ck">
      <ConsoleHead
        title="Exam-day check-in"
        lede={`Scan each candidate’s admit card at the door. A genuine, current card for this centre and shift marks the candidate present.${exam ? ` ${exam.name}.` : ''}`}
      />
      <ExamGate>
        {isCentre && !own ? (
          <Alert tone="warn" title="This account is not linked to an exam centre">
            Ask the administrator to link it to your centre.
          </Alert>
        ) : null}
        {examId && chosen ? <Desk key={`${examId}:${chosen}`} examId={examId} centreId={chosen} onChangeCentre={own ? undefined : () => choose('')} /> : null}
        {examId && !chosen && !isCentre ? (
          <Panel title="Choose an exam centre">
            <p className="muted">Check-in is done for one exam centre at a time. Choose the centre whose door is being checked.</p>
            <CentrePicker examId={examId} value="" onChange={choose} />
          </Panel>
        ) : null}
      </ExamGate>
    </div>
  );
}
