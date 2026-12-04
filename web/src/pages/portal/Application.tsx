/* /portal/application: the online application form, from first draft to a frozen, printable record.

   Before submission: a sectioned form (a task list down the side, one section at a time), draft saves (PUT merges what is sent),
   an error summary and inline errors, and "check your answers" with a Change link per row. After submission: the same answers,
   read-only, with the roll number up front, what happens next, the photograph (still changeable until the first shift) and withdrawal. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, api, fmtInr } from '../../lib/api';
import { useExam, useExamPath } from '../../lib/exam';
import type { Exam } from '../../lib/exam';
import { fmtHm, fmtStamp } from '../../lib/format';
import { useApi, useDocTitle, useStored } from '../../lib/hooks';
import { notifyAppChanged, useMyApplication } from '../../lib/portal';
import type { AppDoc } from '../../lib/portal';
import { useSession } from '../../lib/session';
import { useToast } from '../../lib/toast';
import { Alert, Btn, CopyButton, ErrorNote, LinkBtn, Meter, Skeleton } from '../../ui/comp';
import { useAsk } from '../../ui/dialog';
import { Emblem } from '../../ui/graphics';
import { Icon } from '../../ui/Icon';
import { BOARD, HELPLINE, PageHead } from '../../ui/shell';
import { SECTIONS, draftIssues, fieldOfPath, fullPatch, sectionPatch, sectionState, toDraft } from './application-model';
import type { Draft, Issue, SectionId, SectionState } from './application-model';
import { AccessSection, CategorySection, DeclarationSection, DistrictSection, PersonalSection, PhotoSection, PostsSection, SummaryList, summaryRows } from './application-parts';
import { Countdown, ErrorSummary, Live, Portrait, ServerError, StatusTable, StatusTag, fmtWhen, istDate, useExamClock, useExamShifts, useMyPhoto } from './kit';
import type { TagTone } from './kit';
import './application.css';

const TAG: Record<SectionState, { tone: TagTone; text: string }> = {
  done: { tone: 'done', text: 'Completed' },
  doing: { tone: 'doing', text: 'In progress' },
  todo: { tone: 'todo', text: 'Not started' },
  wait: { tone: 'wait', text: 'Cannot start yet' },
};

/* ------------------------------------------------------------------ page */
export default function Application() {
  useDocTitle('Online application');
  const { exam } = useExam();
  const app = useMyApplication();
  const clock = useExamClock();
  const doc = app.data;
  const closes = Date.parse(doc?.window?.closesAt ?? doc?.applicationClosesAt ?? exam?.applicationClosesAt ?? '');
  const closed = Number.isFinite(closes) && clock >= closes;

  const head = (
    <PageHead
      title="Online application"
      icon="clipboard"
      crumbs={[{ label: 'Candidate portal', to: '/portal' }, { label: 'Application' }]}
      lede={exam ? `${exam.name}. Fill in the sections in any order; your draft is saved on the Board’s server, so you can stop and come back.` : undefined}
    />
  );

  if (doc === undefined) {
    return (
      <div className="appl">
        {head}
        <div className="ap-body">{app.error ? <ErrorNote error={app.error} onRetry={() => void app.reload()} title="We could not load your application" /> : <Skeleton lines={6} h={20} />}</div>
      </div>
    );
  }
  const status = doc?.status ?? 'DRAFT';
  const editable = status === 'DRAFT' && !closed && doc?.profileEditable !== false;
  return (
    <div className="appl">
      {head}
      <div className="ap-body">
        {app.error ? (
          <Alert tone="warn" icon="wifi">
            Showing the last good copy of your application; we are reconnecting.
          </Alert>
        ) : null}
        {editable ? <EditView doc={doc} exam={exam} clock={clock} closes={closes} reload={app.reload} /> : <ReadOnlyView doc={doc} exam={exam} clock={clock} closed={closed} reload={app.reload} />}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ editing a draft */
function EditView({ doc, exam, clock, closes, reload }: { doc: AppDoc | null; exam: Exam | null; clock: number; closes: number; reload: () => Promise<void> }) {
  const ex = useExamPath();
  const toast = useToast();
  const ask = useAsk();
  const { session } = useSession();
  const today = istDate(clock);
  const policy = useApi<{ waiverCategories?: string[] }>(ex('/payments/policy'));
  const photo = useMyPhoto(doc?.photo?.version);
  const hasPhoto = !!doc?.photo;
  const serverDraft = useMemo(() => toDraft(doc?.profile), [doc]);

  const [draft, setDraft] = useState<Draft>(() => {
    const d = toDraft(doc?.profile);
    return { ...d, name: d.name || session?.name || '' };
  });
  const [declared, setDeclared] = useState(false);
  const [visited, setVisited] = useStored<string[]>(`ph.appl.visited.${exam?.id ?? ''}`, []);
  const [attempted, setAttempted] = useState<SectionId[]>([]);
  const [serverIssues, setServerIssues] = useState<Issue[]>([]);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [uploading, setUploading] = useState(false);
  const [photoError, setPhotoError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [focusKey, setFocusKey] = useState(0);
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const set = useCallback((patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch })), []);

  /* what is wrong, section by section */
  const photoDeclIssues = useMemo<Issue[]>(
    () => [
      ...(hasPhoto ? [] : [{ key: 'photo', section: 'photo' as SectionId, message: 'Upload your photograph', kind: 'missing' as const }]),
      ...(declared ? [] : [{ key: 'declaration', section: 'declaration' as SectionId, message: 'Confirm the declaration', kind: 'missing' as const }]),
    ],
    [hasPhoto, declared],
  );
  const issues = useMemo(() => [...draftIssues(draft, today), ...photoDeclIssues], [draft, today, photoDeclIssues]);
  const states = useMemo(() => {
    const o = { hasPhoto, declared, visited: visited.includes('access') };
    return Object.fromEntries(SECTIONS.map((s) => [s.id, sectionState(s.id, draft, issues, o)])) as Record<SectionId, SectionState>;
  }, [draft, issues, hasPhoto, declared, visited]);

  const [section, setSection] = useState<SectionId>(() => {
    const d = toDraft(doc?.profile);
    const is = [...draftIssues(d, today), ...(doc?.photo ? [] : [{ key: 'photo', section: 'photo' as SectionId, message: '', kind: 'missing' as const }])];
    const first = (['personal', 'category', 'districts', 'posts', 'photo'] as SectionId[]).find((s) => is.some((i) => i.section === s));
    return first ?? 'declaration';
  });

  const shown = useMemo(() => {
    const live = issues.filter((i) => attempted.includes(i.section));
    const server = serverIssues.filter((s) => !live.some((l) => l.key === s.key));
    return [...live, ...server];
  }, [issues, attempted, serverIssues]);
  const err = useMemo(() => Object.fromEntries(shown.map((i) => [i.key, i.message])), [shown]);
  const summary = shown.filter((i) => i.section === section || section === 'review');

  const dirty = useMemo(() => {
    const is = draftIssues(draft, today);
    return (['personal', 'category', 'access', 'districts', 'posts'] as SectionId[]).some((s) => Object.keys(sectionPatch(s, draft, serverDraft, is)).length > 0);
  }, [draft, serverDraft, today]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  /* focus: the heading when the section changes, a field when the error summary asks for one */
  useEffect(() => {
    if (pendingFocus) {
      const el = formRef.current?.querySelector<HTMLElement>(`[data-field="${pendingFocus}"]`);
      if (el) {
        el.focus();
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      setPendingFocus(null);
    }
  }, [section, pendingFocus]);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    headingRef.current?.focus();
    headingRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [section]);

  /* ---------------------------------------------------------------- saving */
  const absorbServerError = useCallback((e: unknown) => {
    setSaveError(e);
    if (e instanceof ApiError && Array.isArray(e.details)) {
      const mapped: Issue[] = [];
      for (const d of e.details as Array<{ path?: string; message?: string } | string>) {
        if (typeof d === 'string') continue;
        const f = fieldOfPath(d.path ?? '');
        if (d.message) mapped.push({ key: f.key, section: f.section, message: d.message, kind: 'invalid' });
      }
      setServerIssues(mapped);
    }
  }, []);

  /** Saves what changed in one section. 'invalid': the section has mistakes (strict only); 'failed': the server said no. */
  const saveSection = useCallback(
    async (id: SectionId, strict: boolean): Promise<'ok' | 'invalid' | 'failed'> => {
      const is = draftIssues(draft, today);
      const mine = [...is, ...photoDeclIssues].filter((i) => i.section === id);
      if (strict && mine.length) {
        setAttempted((a) => (a.includes(id) ? a : [...a, id]));
        setFocusKey((k) => k + 1);
        return 'invalid';
      }
      // quietly saving on the way out: values that cannot be saved are shown as mistakes, everything else is kept
      if (mine.some((i) => i.kind === 'invalid')) setAttempted((a) => (a.includes(id) ? a : [...a, id]));
      const patch = sectionPatch(id, draft, serverDraft, is);
      if (Object.keys(patch).length === 0) return 'ok';
      setSaving(true);
      setSaveError(null);
      setServerIssues([]);
      try {
        await api(ex('/applications/me')!, { method: 'PUT', body: patch });
        await reload();
        notifyAppChanged();
        setSavedAt(Date.now());
        return 'ok';
      } catch (e) {
        absorbServerError(e);
        if (e instanceof ApiError && (e.code === 'WINDOW_CLOSED' || e.code === 'ALREADY_SUBMITTED' || e.code === 'APPLICATION_WITHDRAWN')) void reload();
        return 'failed';
      } finally {
        setSaving(false);
      }
    },
    [draft, today, serverDraft, photoDeclIssues, ex, reload, absorbServerError],
  );

  const goSection = useCallback(
    async (target: SectionId, focus?: string) => {
      if (target === section) {
        if (focus) setPendingFocus(focus);
        return;
      }
      if (section === 'access' && !visited.includes('access')) setVisited([...visited, 'access']);
      if ((await saveSection(section, false)) === 'failed') return;
      setSection(target);
      setNavOpen(false);
      if (focus) setPendingFocus(focus);
    },
    [section, saveSection, visited, setVisited],
  );

  const order = SECTIONS.map((s) => s.id);
  const idx = order.indexOf(section);

  const onContinue = async () => {
    if (section === 'review') return void submit();
    if (section === 'access' && !visited.includes('access')) setVisited([...visited, 'access']);
    const r = await saveSection(section, true);
    if (r === 'ok') {
      setSection(order[idx + 1]!);
      setNavOpen(false);
    }
  };

  const uploadPhoto = async (blob: Blob, type: string) => {
    if (doc?.status !== 'DRAFT') {
      const r = await ask({ title: 'Replace your photograph?', body: 'A new photograph replaces your admit card. The old card, including its QR code, stops being valid at once.', confirmLabel: 'Upload the new photograph' });
      if (!r.ok) return;
    }
    setUploading(true);
    setPhotoError(null);
    try {
      const r = await api<{ photo: { version: number }; unchanged?: boolean }>(ex('/applications/me/photo')!, { method: 'PUT', raw: blob, headers: { 'content-type': type } });
      await reload();
      notifyAppChanged();
      toast.ok(r.unchanged ? 'That photograph is already on your application.' : `Photograph uploaded (version ${r.photo.version}).`);
    } catch (e) {
      setPhotoError(e);
    } finally {
      setUploading(false);
    }
  };

  /* ---------------------------------------------------------------- submitting */
  const [submitError, setSubmitError] = useState<unknown>(null);
  const submit = async () => {
    setSubmitError(null);
    if (issues.length > 0) {
      setAttempted(SECTIONS.map((s) => s.id));
      setFocusKey((k) => k + 1);
      return;
    }
    setSubmitting(true);
    try {
      const patch = fullPatch(draft, serverDraft, draftIssues(draft, today));
      if (Object.keys(patch).length) await api(ex('/applications/me')!, { method: 'PUT', body: patch });
      await api(ex('/applications/me/submit')!, { method: 'POST' });
      notifyAppChanged();
      await reload();
      toast.ok('Application submitted.');
    } catch (e) {
      absorbServerError(e);
      setSubmitError(e);
      setAttempted(SECTIONS.map((s) => s.id));
      setFocusKey((k) => k + 1);
      if (e instanceof ApiError && (e.code === 'WINDOW_CLOSED' || e.code === 'APPLICATION_WITHDRAWN')) void reload();
    } finally {
      setSubmitting(false);
    }
  };

  /* ---------------------------------------------------------------- render */
  const required = SECTIONS.filter((s) => s.id !== 'review' && !s.optional);
  const done = required.filter((s) => states[s.id] === 'done').length;
  const cur = SECTIONS[idx]!;
  const waiverCats = policy.data?.waiverCategories;
  const feeText = fmtInr(exam?.feePaise ?? 50_000);
  const go = (s: SectionId) => void goSection(s);
  const firstIssueFor = (s: SectionId): string | undefined => issues.find((i) => i.section === s)?.key;

  const content = (() => {
    switch (section) {
      case 'personal':
        return <PersonalSection d={draft} set={set} err={err} today={today} />;
      case 'category':
        return <CategorySection d={draft} set={set} err={err} feeText={feeText} waiverCategories={waiverCats} />;
      case 'access':
        return <AccessSection d={draft} set={set} err={err} />;
      case 'districts':
        return <DistrictSection d={draft} set={set} err={err} />;
      case 'posts':
        return <PostsSection d={draft} set={set} err={err} />;
      case 'photo':
        return <PhotoSection url={photo.url} loading={photo.loading} version={doc?.photo?.version ?? null} name={draft.name} error={err.photo} frozen={false} uploading={uploading} onUpload={uploadPhoto} />;
      case 'declaration':
        return <DeclarationSection declared={declared} setDeclared={setDeclared} err={err.declaration} />;
      case 'review':
        return (
          <div className="ap-fields">
            <p className="ap-lead">Check your answers before you submit. Use <b>Change</b> to go back to a section; your other answers stay as they are.</p>
            <SummaryList
              rows={summaryRows(draft, {
                hasPhoto,
                photo: (
                  <span className="ap-sum-photo">
                    <Portrait url={photo.url} name={draft.name} size={56} loading={photo.loading} />
                    <span className="muted">Version {doc?.photo?.version}</span>
                  </span>
                ),
                declared,
                go: (s) => void goSection(s, firstIssueFor(s)),
              })}
            />
            <Alert tone="warn" title="After you submit">
              <ul className="ap-plain">
                <li>
                  You are issued a roll number at once, and the form is <b>frozen</b>: you can replace only your photograph, until the first shift starts.
                </li>
                <li>Your application is complete when the fee ({feeText}) is paid or waived. Only complete applications are allotted a seat.</li>
              </ul>
            </Alert>
            {submitError ? <ServerError error={submitError} title="Your application was not submitted" /> : null}
          </div>
        );
    }
  })();

  return (
    <>
      <Deadline closes={closes} clock={clock} opens={Date.parse(doc?.window?.opensAt ?? exam?.applicationOpensAt ?? '')} />
      <div className="ap-layout">
        <nav className={`ap-nav ${navOpen ? 'open' : ''}`} aria-label="Application sections">
          <button type="button" className="ap-nav-toggle" aria-expanded={navOpen} onClick={() => setNavOpen((o) => !o)}>
            <span>
              <b>
                Section {idx + 1} of {SECTIONS.length}:
              </b>{' '}
              {cur.label}
            </span>
            <Icon name={navOpen ? 'chevron-up' : 'chevron-down'} size={18} />
          </button>
          <div className="ap-nav-list">
            <p className="ap-prog">
              <b>
                {done} of {required.length}
              </b>{' '}
              required sections complete
            </p>
            <Meter value={done / required.length} tone="ok" label="Required sections complete" />
            <ol>
              {SECTIONS.map((s, i) => {
                const st = states[s.id];
                const tag = s.optional && st === 'todo' ? { tone: 'todo' as TagTone, text: 'Optional' } : TAG[st];
                return (
                  <li key={s.id} className={s.id === section ? 'here' : ''}>
                    <button type="button" onClick={() => void goSection(s.id)} aria-current={s.id === section ? 'step' : undefined}>
                      <span className="n" aria-hidden="true">
                        {st === 'done' ? <Icon name="check" size={14} stroke={2.8} /> : i + 1}
                      </span>
                      <span className="t">
                        <b>{s.label}</b>
                        <small>{s.hint}</small>
                      </span>
                      <StatusTag tone={tag.tone}>{tag.text}</StatusTag>
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
        </nav>

        <form
          ref={formRef}
          className="ap-card"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void onContinue();
          }}
        >
          <ErrorSummary
            items={summary.map((i) => ({ key: i.key, message: section === 'review' ? `${i.message}` : i.message }))}
            focusKey={focusKey}
            onGo={(key) => {
              const target = shown.find((i) => i.key === key)?.section ?? section;
              void goSection(target, key);
            }}
          />
          {saveError ? <ServerError error={saveError} title="Your draft could not be saved" /> : null}
          <header className="ap-head">
            <p className="ap-step">
              Section {idx + 1} of {SECTIONS.length}
              {cur.optional ? ' · optional' : ''}
            </p>
            <h2 ref={headingRef} tabIndex={-1}>
              {cur.label}
            </h2>
          </header>
          {content}
          {section === 'photo' && photoError ? <ServerError error={photoError} title="The photograph was not uploaded" /> : null}
          <footer className="ap-actions">
            <div className="ap-savestate" role="status" aria-live="polite">
              {saving ? 'Saving…' : dirty ? 'You have changes that are not saved yet.' : savedAt ? `Draft saved at ${fmtHm(savedAt)} IST.` : 'Nothing to save yet.'}
            </div>
            <div className="row">
              {idx > 0 ? (
                <Btn variant="ghost" icon="arrow-left" onClick={() => void goSection(order[idx - 1]!)}>
                  Back
                </Btn>
              ) : null}
              {section !== 'review' ? (
                <Btn variant="outline" busy={saving} onClick={() => void saveSection(section, false).then((r) => r === 'ok' && toast.info('Draft saved.'))}>
                  Save draft
                </Btn>
              ) : null}
              <Btn type="submit" variant={section === 'review' ? 'cta' : 'primary'} size="lg" busy={saving || submitting} iconRight={section === 'review' ? 'send' : 'arrow-right'}>
                {section === 'review' ? 'Submit application' : 'Save and continue'}
              </Btn>
            </div>
          </footer>
          <p className="ap-session">
            Signed in{session?.name ? ` as ${session.name}` : ''}. Your session ends at {fmtHm((session?.exp ?? 0) * 1000)} IST; whatever you saved stays on your draft. Helpline {HELPLINE}.
          </p>
        </form>
      </div>
      <Live text={savedAt ? `Draft saved at ${fmtHm(savedAt)}` : ''} />
    </>
  );
}

/** The window's closing time and what is left of it, on the examination's clock. */
function Deadline({ closes, clock, opens }: { closes: number; clock: number; opens: number }) {
  if (!Number.isFinite(closes)) return null;
  const notOpen = Number.isFinite(opens) && clock < opens;
  return (
    <div className="ap-deadline" role="group" aria-label="Application window">
      <div>
        <span className="k">{notOpen ? 'Applications open' : 'Applications close'}</span>
        <b>{fmtWhen(notOpen ? opens : closes)}</b>
      </div>
      <div>
        <span className="k">{notOpen ? 'Opens in' : 'Time left'}</span>
        <Countdown to={notOpen ? opens : closes} now={clock} />
      </div>
      <p>{notOpen ? 'You can prepare your draft now; it is kept for you.' : 'Submit before this time. A draft that is not submitted by then cannot be submitted.'}</p>
    </div>
  );
}

/* ------------------------------------------------------------------ after submission: the frozen record */
function ReadOnlyView({ doc, exam, clock, closed, reload }: { doc: AppDoc | null; exam: Exam | null; clock: number; closed: boolean; reload: () => Promise<void> }) {
  const ex = useExamPath();
  const toast = useToast();
  const ask = useAsk();
  const { session } = useSession();
  const { first } = useExamShifts();
  const photo = useMyPhoto(doc?.photo?.version);
  const draft = useMemo(() => toDraft(doc?.profile), [doc]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [photoError, setPhotoError] = useState<unknown>(null);
  const [uploading, setUploading] = useState(false);
  const [changing, setChanging] = useState(false);

  const status = doc?.status ?? 'DRAFT';
  const withdrawn = status === 'WITHDRAWN';
  const complete = status === 'COMPLETE';
  const draftClosed = status === 'DRAFT';
  const photoOpen = !withdrawn && !draftClosed && (first === null || clock < first);
  const fee = doc?.feeDue?.amountPaise ?? exam?.feePaise ?? 0;
  const closesMs = Date.parse(doc?.window?.closesAt ?? doc?.applicationClosesAt ?? exam?.applicationClosesAt ?? '');

  const withdraw = async () => {
    const r = await ask({
      title: 'Withdraw your application?',
      tone: 'danger',
      confirmLabel: 'Withdraw application',
      body: (
        <>
          <p>
            Your seat is released and any admit card you hold is cancelled: its QR code stops verifying. This cannot be undone from this page. Withdrawing does not refund the examination fee.
          </p>
          <p className="muted small">Roll number {doc?.rollNo}</p>
        </>
      ),
      input: { label: 'Reason (optional)', multiline: true, hint: 'Kept on your application record.' },
    });
    if (!r.ok) return;
    setBusy(true);
    setError(null);
    try {
      await api(ex('/applications/me/withdraw')!, { method: 'POST', body: r.value ? { reason: r.value } : {} });
      notifyAppChanged();
      await reload();
      toast.ok('Your application was withdrawn.');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const upload = async (blob: Blob, type: string) => {
    const r = await ask({ title: 'Replace your photograph?', body: 'A new photograph replaces your admit card. The old card, including its QR code, stops being valid at once, and a new one is generated.', confirmLabel: 'Upload the new photograph' });
    if (!r.ok) return;
    setUploading(true);
    setPhotoError(null);
    try {
      const out = await api<{ photo: { version: number }; unchanged?: boolean }>(ex('/applications/me/photo')!, { method: 'PUT', raw: blob, headers: { 'content-type': type } });
      await reload();
      notifyAppChanged();
      setChanging(false);
      toast.ok(out.unchanged ? 'That photograph is already on your application.' : `Photograph uploaded (version ${out.photo.version}). Your admit card is being replaced.`);
    } catch (e) {
      setPhotoError(e);
    } finally {
      setUploading(false);
    }
  };

  const rows = summaryRows(draft, {
    hasPhoto: !!doc?.photo,
    photo: (
      <span className="ap-sum-photo">
        <Portrait url={photo.url} name={draft.name} size={56} loading={photo.loading} />
        <span className="muted">Version {doc?.photo?.version}</span>
      </span>
    ),
    declared: !draftClosed,
    go: undefined,
  });
  const photoRow = photoOpen ? rows.map((r) => (r.key === 'photo' ? { ...r, onChange: () => setChanging(true) } : r)) : rows;

  const tag = withdrawn ? { tone: 'bad' as TagTone, t: 'Withdrawn' } : draftClosed ? { tone: 'bad' as TagTone, t: 'Not submitted' } : complete ? { tone: 'done' as TagTone, t: 'Complete' } : { tone: 'warn' as TagTone, t: 'Submitted, fee due' };

  return (
    <>
      <div className="no-print">
        {withdrawn ? (
          <Alert tone="bad" title="This application was withdrawn">
            Withdrawn {fmtWhen(doc?.withdrawnAt)}
            {doc?.withdrawReason ? `: “${doc.withdrawReason}”` : ''}. It can no longer be changed, and no admit card is issued for it. Your answers are kept below for your records.
          </Alert>
        ) : draftClosed ? (
          <Alert tone="warn" title="The application window has closed">
            Applications closed {fmtWhen(closesMs)} and this draft was not submitted, so it cannot be edited or submitted now. Your saved answers are shown below. The helpline is {HELPLINE}.
          </Alert>
        ) : (
          <section className="pp-confirm" aria-labelledby="ap-confirm-h">
            <Icon name="check-circle" size={26} />
            <div>
              <h2 id="ap-confirm-h">Application submitted</h2>
              <p>Your roll number</p>
              <p className="roll mono" aria-label={`Roll number ${doc?.rollNo}`}>
                {doc?.rollNo}
              </p>
              <p className="muted small">
                Submitted {fmtWhen(doc?.submittedAt)}. Keep this number: you need it for your admit card, for the helpline, and with your date of birth to look up your result.
              </p>
              <CopyButton text={doc?.rollNo ?? ''} label="Copy roll number" />
            </div>
          </section>
        )}
        {error ? <ServerError error={error} title="Your application was not withdrawn" /> : null}

        {!withdrawn && !draftClosed ? (
          <>
            <StatusTable
              caption="Your application status"
              rows={[
                {
                  label: 'Your application',
                  tag: <StatusTag tone={tag.tone}>{tag.t}</StatusTag>,
                  means: complete ? 'The fee is paid or waived, so your application is complete and you are in the pool for seat allotment.' : 'Your roll number is issued and your answers are frozen. The application is complete only when the fee is paid or waived.',
                  next: complete ? (
                    <Link to="/portal/admit-card">Look for your admit card</Link>
                  ) : (
                    <>
                      <p>
                        Pay the examination fee of <b>{fmtInr(fee)}</b>.
                      </p>
                      <LinkBtn to="/portal/fee" size="sm" iconRight="arrow-right">
                        Go to the fee page
                      </LinkBtn>
                    </>
                  ),
                },
              ]}
            />
            <section className="ap-next" aria-labelledby="ap-next-h">
              <h2 id="ap-next-h">What happens next</h2>
              <ol>
                {complete ? null : (
                  <li>
                    <b>You pay the fee</b> on the fee page, or it is waived if your claim is in a waived category. You are taken to the bank’s page and brought back here.
                  </li>
                )}
                <li>
                  <b>Seats are allotted</b> after applications close{Number.isFinite(closesMs) ? ` (${fmtWhen(closesMs)})` : ''}: first preferences first, then by the time you submitted. Only complete applications are allotted a seat.
                </li>
                <li>
                  <b>Your admit card appears</b> on your dashboard and on the admit card page, with your centre, shift, seat and a QR code anyone can check.
                </li>
                <li>
                  <b>If your photograph or seat changes</b>, a new card replaces the old one and the old card stops verifying at once.
                </li>
              </ol>
            </section>
          </>
        ) : null}

        {!withdrawn && !draftClosed ? (
          <Alert tone="info" title="Your answers are frozen">
            {photoOpen ? `Only your photograph can still be replaced, until the first shift starts${first ? ` (${fmtWhen(first)})` : ''}.` : 'The examination has started, so nothing can be changed now.'} Seat allotment and your admit card are made from exactly what you submitted.
          </Alert>
        ) : null}

        {changing ? (
          <section className="ap-card ap-photo-change" aria-labelledby="ap-pc-h">
            <h2 id="ap-pc-h">Replace your photograph</h2>
            <PhotoSection url={photo.url} loading={photo.loading} version={doc?.photo?.version ?? null} name={draft.name} frozen uploading={uploading} onUpload={upload} />
            {photoError ? <ServerError error={photoError} title="The photograph was not uploaded" /> : null}
            <div className="row">
              <Btn variant="ghost" onClick={() => setChanging(false)}>
                Cancel
              </Btn>
            </div>
          </section>
        ) : null}
      </div>

      <section className="doc pp-doc ap-printdoc" aria-labelledby="ap-sum-h">
        <div className="pp-micro top" aria-hidden="true">
          {`${BOARD} · ParikshaHub · `.repeat(14)}
        </div>
        <header className="ap-print-head">
          <Emblem size={52} />
          <div>
            <p className="b">{BOARD}</p>
            <h2 id="ap-sum-h">Application summary</h2>
            <p className="muted small">{exam?.name}</p>
          </div>
          <div className="r">
            <span className="k">Roll number</span>
            <b className="mono">{doc?.rollNo ?? 'not issued'}</b>
            <StatusTag tone={tag.tone}>{tag.t}</StatusTag>
          </div>
        </header>
        <SummaryList rows={photoRow} />
        <p className="ap-print-foot small muted">
          {session?.name ? `${session.name} · ` : ''}Printed {fmtStamp(clock)} from {typeof location !== 'undefined' ? location.host : ''}. Helpline {HELPLINE}.
        </p>
        <div className="pp-micro bottom" aria-hidden="true">
          {`${BOARD} · ParikshaHub · `.repeat(14)}
        </div>
      </section>

      {!draftClosed ? (
        <div className="ap-foot no-print">
          <Btn variant="outline" icon="print" onClick={() => window.print()}>
            Print this summary
          </Btn>
          {!withdrawn ? (
            <Btn variant="danger" className="ap-withdraw" icon="log-out" busy={busy} onClick={() => void withdraw()}>
              Withdraw application
            </Btn>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
