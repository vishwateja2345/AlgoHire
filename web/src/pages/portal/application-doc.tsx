/* The printable record of a submitted application, in the same official-document language as the fee receipt: a white sheet, thin rules,
   a labelled grid, a photograph box. It records what was submitted; it is not an admit card. */
import { districtName, postTitle } from '../../lib/reference';
import { HELPLINE } from '../../ui/shell';
import { categoryLabel, normalizePhone, waiverLabel } from './application-model';
import type { Draft } from './application-model';
import { fmtDob, showPhone } from './application-parts';
import { Portrait, fmtWhen } from './kit';
import { DocFoot, DocGrid, DocHead, DocSheet, DocSplit, DocTitle } from './official';

export interface ApplicationDocProps {
  examName: string;
  rollNo: string | null;
  /** plain words: Complete, Submitted, fee due, Withdrawn, Not submitted */
  status: string;
  /** Paid, Waived, or the amount still due */
  fee: string;
  draft: Draft;
  submittedAt?: string | null;
  photo: { url: string | null; loading: boolean; version: number | null };
  declared: boolean;
  printedAt: string;
  host: string;
}

export function ApplicationDoc({ examName, rollNo, status, fee, draft, submittedAt, photo, declared, printedAt, host }: ApplicationDocProps) {
  const phone = normalizePhone(draft.phone);
  const needs = [draft.groundFloor ? 'Ground-floor seat' : null, draft.scribe ? 'Scribe' : null].filter(Boolean).join(', ') || 'None requested';
  const dist = draft.districts.filter(Boolean);
  const dash = (s: string): string => s.trim() || '—';
  return (
    <DocSheet label="Application summary" className="ap-doc">
      <DocHead exam={examName} numberLabel="Roll number" number={rollNo ?? 'Not issued'} />
      <DocTitle id="ap-sum-h">Application summary</DocTitle>
      <DocGrid
        cells={[
          { label: 'Application status', value: status },
          { label: 'Submitted on', value: submittedAt ? fmtWhen(submittedAt) : 'Not submitted', span: 2 },
          { label: 'Examination fee', value: fee },
        ]}
      />
      <DocSplit side={<Portrait url={photo.url} name={draft.name} size={120} loading={photo.loading} />} caption={photo.version ? `Photograph, version ${photo.version}` : 'No photograph uploaded'}>
        <DocGrid
          cols={3}
          cells={[
            { label: 'Candidate’s full name', value: dash(draft.name), span: 3, big: true },
            { label: 'Date of birth', value: dash(fmtDob(draft.dob)) },
            { label: 'Mobile number', value: dash(showPhone(phone, draft.phone)), span: 2, mono: true },
            { label: 'Email address', value: dash(draft.email), span: 3 },
            { label: 'Category', value: draft.category ? `${categoryLabel(draft.category)} (${draft.category})` : '—' },
            { label: 'Fee waiver', value: draft.waive ? `${waiverLabel(draft.waiverCategory)}, certificate ${dash(draft.certificateNo)}` : 'Not claimed', span: 2 },
            { label: 'Access arrangements', value: needs, span: 3 },
          ]}
        />
      </DocSplit>
      <DocGrid
        cells={[
          {
            label: 'District preferences',
            span: 2,
            value: dist.length ? (
              <ol>
                {dist.map((c) => (
                  <li key={c}>{districtName(c)}</li>
                ))}
              </ol>
            ) : (
              '—'
            ),
          },
          {
            label: 'Post preferences',
            span: 2,
            value: draft.posts.length ? (
              <ol>
                {draft.posts.map((id) => (
                  <li key={id}>{postTitle(id)}</li>
                ))}
              </ol>
            ) : (
              '—'
            ),
          },
        ]}
      />
      <DocFoot>
        <p>{declared ? 'The candidate declared that the information given is true and complete.' : 'No declaration was made: this application was not submitted.'}</p>
        <p>
          Printed {printedAt}
          {host ? ` from ${host}` : ''}. Helpline {HELPLINE}. This summary records what was submitted; it is not an admit card.
        </p>
      </DocFoot>
    </DocSheet>
  );
}
