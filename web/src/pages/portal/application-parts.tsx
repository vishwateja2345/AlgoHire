/* The sections of the application form (one component each) and the summary list used for "check your answers". */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { fmtBytes } from '../../lib/format';
import { CATEGORIES, DISTRICTS, POSTS, WAIVER_CATEGORIES, districtName, postTitle } from '../../lib/reference';
import { Alert, Btn } from '../../ui/comp';
import { Icon } from '../../ui/Icon';
import { Portrait } from './kit';
import { MAX_PHOTO_BYTES, MAX_POSTS, MIN_DOB, categoryLabel, normalizePhone, waiverLabel } from './application-model';
import type { Draft } from './application-model';

export interface FieldAttrs {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
  'data-field': string;
}

/** A labelled control with its hint and error wired to it (`aria-describedby`), and a `data-field` the error summary can jump to. */
export function FormField({ name, label, hint, error, required, children }: { name: string; label: ReactNode; hint?: ReactNode; error?: string; required?: boolean; children: (a: FieldAttrs) => ReactNode }) {
  const uid = useId();
  const id = `${uid}${name}`;
  const hintId = hint ? `${id}-h` : undefined;
  const errId = error ? `${id}-e` : undefined;
  return (
    <div className={`field ${error ? 'invalid' : ''}`}>
      <label htmlFor={id}>
        {label}
        {required ? (
          <span className="req" aria-hidden="true">
            *
          </span>
        ) : null}
      </label>
      {hint ? (
        <span className="hint" id={hintId}>
          {hint}
        </span>
      ) : null}
      {error ? (
        <span className="error" id={errId}>
          <Icon name="alert-circle" size={14} />
          <span>
            <span className="sr-only">Error: </span>
            {error}
          </span>
        </span>
      ) : null}
      {children({ id, 'aria-describedby': [hintId, errId].filter(Boolean).join(' ') || undefined, 'aria-invalid': error ? true : undefined, 'data-field': name })}
    </div>
  );
}

interface SectionProps {
  d: Draft;
  set: (patch: Partial<Draft>) => void;
  err: Record<string, string>;
}

/* ------------------------------------------------------------------ 1. personal details */
export function PersonalSection({ d, set, err, today }: SectionProps & { today: string }) {
  return (
    <div className="ap-fields">
      <FormField name="name" label="Full name" hint="Exactly as on your photo ID. It is printed on your admit card." error={err.name} required>
        {(a) => <input {...a} type="text" autoComplete="name" value={d.name} onChange={(e) => set({ name: e.target.value })} />}
      </FormField>
      <FormField name="dob" label="Date of birth" hint="With your roll number, this is how you look up your result." error={err.dob} required>
        {(a) => <input {...a} type="date" autoComplete="bday" min={MIN_DOB} max={today} value={d.dob} onChange={(e) => set({ dob: e.target.value })} />}
      </FormField>
      <FormField name="phone" label="Mobile number" hint="10 digits; we add +91. For a number outside India, start with + and the country code. SMS and WhatsApp messages about your admit card and result go here." error={err.phone} required>
        {(a) => <input {...a} type="tel" inputMode="tel" autoComplete="tel" value={d.phone} onChange={(e) => set({ phone: e.target.value })} />}
      </FormField>
      <FormField name="email" label="Email address" hint="A working address you can read before the examination." error={err.email} required>
        {(a) => <input {...a} type="email" autoComplete="email" spellCheck={false} value={d.email} onChange={(e) => set({ email: e.target.value })} />}
      </FormField>
    </div>
  );
}

/* ------------------------------------------------------------------ 2. category and fee waiver */
export function CategorySection({ d, set, err, feeText, waiverCategories }: SectionProps & { feeText: string; waiverCategories?: string[] }) {
  const policy = waiverCategories?.length ? waiverCategories.map((c) => waiverLabel(c)).join(', ') : null;
  return (
    <div className="ap-fields">
      <fieldset className={`ap-set ${err.category ? 'invalid' : ''}`} aria-describedby={err.category ? 'ap-cat-err' : undefined}>
        <legend>
          Category<span className="req" aria-hidden="true"> *</span>
        </legend>
        <p className="hint">As per your government-issued category certificate.</p>
        {err.category ? (
          <p className="error" id="ap-cat-err">
            <Icon name="alert-circle" size={14} />
            <span>
              <span className="sr-only">Error: </span>
              {err.category}
            </span>
          </p>
        ) : null}
        <div className="ap-choices">
          {CATEGORIES.map((c, i) => (
            <label className="radio" key={c.code}>
              <input type="radio" name="category" value={c.code} data-field={i === 0 ? 'category' : undefined} checked={d.category === c.code} onChange={() => set({ category: c.code })} />
              <span>
                {c.label} <span className="muted">({c.code})</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="ap-set">
        <legend>Fee waiver</legend>
        <p className="hint">
          The examination fee is {feeText}. {policy ? <>The fee policy waives it in full for: {policy}.</> : 'Candidates in the categories listed below can claim a full waiver.'}
        </p>
        <label className="check">
          <input type="checkbox" data-field="waive" checked={d.waive} onChange={(e) => set(e.target.checked ? { waive: true } : { waive: false, waiverCategory: '', certificateNo: '' })} />
          <span>I am claiming a fee waiver</span>
        </label>
        {d.waive ? (
          <div className="ap-nested">
            <FormField name="waiverCategory" label="Waiver category" error={err.waiverCategory} required>
              {(a) => (
                <select {...a} value={d.waiverCategory} onChange={(e) => set({ waiverCategory: e.target.value })}>
                  <option value="">Choose a category</option>
                  {WAIVER_CATEGORIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.label}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
            <FormField name="certificateNo" label="Certificate number" hint="3 to 40 characters, as printed on the certificate." error={err.certificateNo} required>
              {(a) => <input {...a} type="text" autoComplete="off" value={d.certificateNo} onChange={(e) => set({ certificateNo: e.target.value })} />}
            </FormField>
            <Alert tone="info" title="What happens to a claim">
              When you submit, a claim in a category the fee policy waives is applied automatically and your application is complete without any payment. The certificate number is kept on your application record. If the category is not waived, the fee stays due and the fee page says so.
            </Alert>
          </div>
        ) : null}
      </fieldset>
    </div>
  );
}

/* ------------------------------------------------------------------ 3. access arrangements */
export function AccessSection({ d, set }: SectionProps) {
  return (
    <div className="ap-fields">
      <fieldset className="ap-set">
        <legend>Arrangements you need on the examination day</legend>
        <p className="hint">Tick only what you need. Leave both empty if you need neither.</p>
        <div className="ap-choices">
          <label className="check">
            <input type="checkbox" data-field="groundFloor" checked={d.groundFloor} onChange={(e) => set({ groundFloor: e.target.checked })} />
            <span>
              <b>Ground-floor seat</b>
              <small className="muted block">A room on the ground floor, so you do not have to use stairs.</small>
            </span>
          </label>
          <label className="check">
            <input type="checkbox" checked={d.scribe} onChange={(e) => set({ scribe: e.target.checked })} />
            <span>
              <b>Scribe</b>
              <small className="muted block">Someone at the centre writes your answers for you.</small>
            </span>
          </label>
        </div>
      </fieldset>
      <section className="ap-explain" aria-labelledby="ap-access-how">
        <h3 id="ap-access-how">How these are honoured</h3>
        <ol>
          <li>
            Seats allotted to candidates who asked for a ground-floor room or a scribe come <b>first</b>, before anyone else is placed, and only in rooms that have that facility.
          </li>
          <li>Those seats are held back from every other candidate until all such requests are placed, so a late request never finds them taken.</li>
          <li>After allotment the Board checks automatically that every ground-floor and scribe request was given a matching seat. Your admit card prints the arrangement.</li>
          <li>You cannot add or remove an arrangement after you submit, because seats are allotted from what you submitted.</li>
        </ol>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ 4. district preferences */
const ORDINAL = ['1st', '2nd', '3rd'];
export function DistrictSection({ d, set, err }: SectionProps) {
  const setAt = (i: number, code: string) => {
    const next = [...d.districts] as Draft['districts'];
    next[i] = code;
    set({ districts: next });
  };
  return (
    <div className="ap-fields">
      <div className="ap-fields tight">
        {[0, 1, 2].map((i) => (
          <FormField key={i} name={`district-${i + 1}`} label={`${ORDINAL[i]} preference`} hint={i === 0 ? 'Required.' : 'Optional.'} error={err[`district-${i + 1}`]} required={i === 0}>
            {(a) => (
              <select {...a} value={d.districts[i]} onChange={(e) => setAt(i, e.target.value)}>
                <option value="">{i === 0 ? 'Choose a district' : 'No further preference'}</option>
                {DISTRICTS.filter((x) => x.code === d.districts[i] || !d.districts.includes(x.code)).map((x) => (
                  <option key={x.code} value={x.code}>
                    {x.name}
                  </option>
                ))}
              </select>
            )}
          </FormField>
        ))}
      </div>
      <section className="ap-explain" aria-labelledby="ap-dist-how">
        <h3 id="ap-dist-how">How a centre is chosen for you</h3>
        <ol>
          <li>Every candidate’s 1st preference is placed before any 2nd preference, and every 2nd before any 3rd.</li>
          <li>Within a round, candidates are placed in the order they submitted their applications. Submitting early helps; filling in preferences carefully helps more.</li>
          <li>If none of your districts has a free seat, you are placed in the district with the most seats left, and the allotment marks it as a fallback.</li>
          <li>No centre is ever given more candidates than it has seats.</li>
        </ol>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ 5. post preferences */
const DEPTS = Array.from(new Set(POSTS.map((p) => p.deptNo))).map((n) => ({ n, name: POSTS.find((p) => p.deptNo === n)!.dept, posts: POSTS.filter((p) => p.deptNo === n) }));

export function PostsSection({ d, set, err }: SectionProps) {
  const [q, setQ] = useState('');
  const picked = d.posts;
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? DEPTS.filter((x) => x.name.toLowerCase().includes(s)) : DEPTS;
  }, [q]);
  const toggle = (id: string) => set({ posts: picked.includes(id) ? picked.filter((x) => x !== id) : picked.length >= MAX_POSTS ? picked : [...picked, id] });
  const move = (i: number, by: number) => {
    const next = [...picked];
    const j = i + by;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j]!, next[i]!];
    set({ posts: next });
  };
  const errId = 'ap-posts-err';
  return (
    <div className="ap-fields">
      <div className={`field ${err.posts ? 'invalid' : ''}`}>
        <span className="label" id="ap-posts-label">
          Posts you want to be considered for<span className="req" aria-hidden="true"> *</span>
        </span>
        <span className="hint">Choose up to {MAX_POSTS}. The order matters: your first choice is your most preferred post.</span>
        {err.posts ? (
          <span className="error" id={errId}>
            <Icon name="alert-circle" size={14} />
            <span>
              <span className="sr-only">Error: </span>
              {err.posts}
            </span>
          </span>
        ) : null}
      </div>

      <div className="ap-picked" data-field="posts" tabIndex={-1} role="group" aria-labelledby="ap-posts-label" aria-describedby={err.posts ? errId : undefined}>
        <div className="head">
          <b>Your choices</b>
          <span className="muted" aria-live="polite">
            {picked.length} of {MAX_POSTS} chosen
          </span>
        </div>
        {picked.length ? (
          <ol>
            {picked.map((id, i) => (
              <li key={id}>
                <span className="rank" aria-hidden="true">
                  {i + 1}
                </span>
                <span className="t">{postTitle(id)}</span>
                <span className="btns">
                  <button type="button" className="ap-icon" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move ${postTitle(id)} up to choice ${i}`}>
                    <Icon name="arrow-up" size={16} />
                  </button>
                  <button type="button" className="ap-icon" onClick={() => move(i, 1)} disabled={i === picked.length - 1} aria-label={`Move ${postTitle(id)} down to choice ${i + 2}`}>
                    <Icon name="arrow-down" size={16} />
                  </button>
                  <button type="button" className="ap-icon" onClick={() => toggle(id)} aria-label={`Remove ${postTitle(id)}`}>
                    <Icon name="x" size={16} />
                  </button>
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="muted ap-none">Nothing chosen yet. Pick posts from the list below.</p>
        )}
      </div>

      <div className="field">
        <label htmlFor="ap-post-search">Search departments</label>
        <input id="ap-post-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="For example: Revenue, Health, Forest" autoComplete="off" />
        <span className="hint" aria-live="polite">
          {shown.length} of {DEPTS.length} departments shown
        </span>
      </div>

      <ul className="ap-depts">
        {shown.map((x) => (
          <li key={x.n}>
            <span className="dn">{x.name}</span>
            <span className="pb">
              {x.posts.map((p) => {
                const at = picked.indexOf(p.id);
                const on = at >= 0;
                return (
                  <button key={p.id} type="button" className={`ap-post ${on ? 'on' : ''}`} aria-pressed={on} disabled={!on && picked.length >= MAX_POSTS} onClick={() => toggle(p.id)} aria-label={`${p.title}${on ? `, choice ${at + 1}, press to remove` : ', press to add'}`}>
                    {on ? <Icon name="check" size={14} stroke={2.6} /> : <Icon name="plus" size={14} />}
                    Post {p.k}
                    {on ? <span className="n">#{at + 1}</span> : null}
                  </button>
                );
              })}
            </span>
          </li>
        ))}
      </ul>
      {!shown.length ? (
        <p className="muted">
          No department matches “{q}”. Clear the search to see all {DEPTS.length}.
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ 6. photograph */

/** Re-encode a large photograph as a JPEG that fits the limit (phone cameras produce 3 to 8 MB files). Null when the browser cannot read it. */
async function shrinkToFit(file: Blob, limit: number): Promise<Blob | null> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    return null;
  }
  let scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  for (let round = 0; round < 6; round++) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * scale));
    c.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    for (const quality of [0.9, 0.8, 0.7, 0.6]) {
      const blob = await new Promise<Blob | null>((res) => c.toBlob(res, 'image/jpeg', quality));
      if (blob && blob.size <= limit) return blob;
    }
    scale *= 0.8;
  }
  return null;
}

export interface PhotoSectionProps {
  /** the photograph the server holds */
  url: string | null;
  loading: boolean;
  version: number | null;
  name: string;
  error?: string;
  /** after submission a new photograph replaces the admit card, so the page asks first */
  frozen: boolean;
  uploading: boolean;
  onUpload: (blob: Blob, type: string) => Promise<void>;
}

export function PhotoSection({ url, loading, version, name, error, frozen, uploading, onUpload }: PhotoSectionProps) {
  const [picked, setPicked] = useState<{ blob: Blob; type: string; preview: string; note: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const camRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<string | null>(null);

  useEffect(
    () => () => {
      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    },
    [],
  );

  const choose = async (f: File | undefined) => {
    if (!f) return;
    setProblem(null);
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    previewRef.current = null;
    setPicked(null);
    const isPngOrJpeg = f.type === 'image/png' || f.type === 'image/jpeg';
    if (!f.type.startsWith('image/')) {
      setProblem(`“${f.name}” is not an image. Choose a PNG or JPEG photograph.`);
      return;
    }
    let blob: Blob = f;
    let note = '';
    if (!isPngOrJpeg || f.size > MAX_PHOTO_BYTES) {
      setWorking(true);
      const small = await shrinkToFit(f, MAX_PHOTO_BYTES);
      setWorking(false);
      if (!small) {
        setProblem(isPngOrJpeg ? `“${f.name}” is ${fmtBytes(f.size)}, over the 1 MB limit, and this browser could not reduce it. Choose a smaller photograph.` : `“${f.name}” is not a PNG or JPEG image, and this browser could not convert it. Choose a PNG or JPEG file.`);
        return;
      }
      blob = small;
      note = isPngOrJpeg
        ? `Your photograph was ${fmtBytes(f.size)}. It was reduced to ${fmtBytes(small.size)} so that it can be uploaded. Check that the preview is still sharp.`
        : `Your photograph was a ${f.type.replace('image/', '').toUpperCase()} file. It was converted to a JPEG of ${fmtBytes(small.size)}. Check the preview.`;
    }
    const preview = URL.createObjectURL(blob);
    previewRef.current = preview;
    setPicked({ blob, type: blob.type || f.type, preview, note });
  };

  return (
    <div className="ap-fields">
      <div className={`ap-photo ${error ? 'invalid' : ''}`} data-field="photo" tabIndex={-1}>
        <div className="cur">
          <span className="cap">{version ? `On your application, version ${version}` : 'Nothing uploaded yet'}</span>
          <Portrait url={url} name={name} size={120} loading={loading} />
          {picked ? (
            <>
              <span className="cap">Chosen, not uploaded yet</span>
              <div className="pp-portrait" style={{ width: 120, height: 154 }}>
                <img src={picked.preview} alt="Preview of the photograph you chose" width={120} height={154} />
              </div>
            </>
          ) : null}
        </div>
        <div className="how">
          {error ? (
            <p className="error" id="ap-photo-err">
              <Icon name="alert-circle" size={14} />
              <span>
                <span className="sr-only">Error: </span>
                {error}
              </span>
            </p>
          ) : null}
          <h3>A good photograph</h3>
          <ul className="ap-guide">
            <li>A recent colour photograph of your face, looking straight at the camera.</li>
            <li>Plain light background, even light, no cap, sunglasses or heavy shadow.</li>
            <li>PNG or JPEG, at most 1 MB. A larger phone photo is reduced for you.</li>
            <li>This photograph is printed on your admit card; the invigilator compares it with your face.</li>
          </ul>
          {frozen ? (
            <Alert tone="warn" title="Changing it replaces your admit card">
              If an admit card has already been made, a new photograph makes a new card. The old card, including its QR code, stops being valid at once.
            </Alert>
          ) : null}
          <div className="row ap-photo-actions">
            <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/*" className="sr-only" tabIndex={-1} aria-hidden="true" onChange={(e) => void choose(e.target.files?.[0])} />
            <input ref={camRef} type="file" accept="image/*" capture="user" className="sr-only" tabIndex={-1} aria-hidden="true" onChange={(e) => void choose(e.target.files?.[0])} />
            <Btn variant="outline" icon="image" onClick={() => fileRef.current?.click()} busy={working}>
              {version || picked ? 'Choose a different file' : 'Choose a file'}
            </Btn>
            <Btn variant="outline" icon="camera" className="ap-cam" onClick={() => camRef.current?.click()}>
              Take a photo
            </Btn>
            {picked ? (
              <Btn
                icon="upload"
                busy={uploading}
                onClick={async () => {
                  await onUpload(picked.blob, picked.type);
                  if (previewRef.current) URL.revokeObjectURL(previewRef.current);
                  previewRef.current = null;
                  setPicked(null);
                  if (fileRef.current) fileRef.current.value = '';
                  if (camRef.current) camRef.current.value = '';
                }}
              >
                Upload this photograph
              </Btn>
            ) : null}
          </div>
          {picked?.note ? <p className="ap-note">{picked.note}</p> : null}
          {problem ? (
            <p className="error" role="alert">
              <Icon name="alert-circle" size={14} />
              <span>{problem}</span>
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ 7. declaration */
export function DeclarationSection({ declared, setDeclared, err }: { declared: boolean; setDeclared: (v: boolean) => void; err?: string }) {
  return (
    <div className="ap-fields">
      <section className="ap-explain" aria-labelledby="ap-decl-h">
        <h3 id="ap-decl-h">Before you submit</h3>
        <ul>
          <li>Everything on this form must be true and your own. The Board can cancel the candidature of anyone found to have given false information.</li>
          <li>After you submit, the form is frozen. Only your photograph can be replaced, until the first shift starts.</li>
          <li>Your roll number is issued when you submit; your application is complete when the fee is paid or waived.</li>
        </ul>
      </section>
      <div className={`field ${err ? 'invalid' : ''}`}>
        {err ? (
          <span className="error" id="ap-decl-err">
            <Icon name="alert-circle" size={14} />
            <span>
              <span className="sr-only">Error: </span>
              {err}
            </span>
          </span>
        ) : null}
        <label className="check">
          <input type="checkbox" data-field="declaration" checked={declared} aria-describedby={err ? 'ap-decl-err' : undefined} onChange={(e) => setDeclared(e.target.checked)} />
          <span>
            <b>I declare that the information I have given is true and complete.</b>
          </span>
        </label>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ check your answers */
export interface SummaryRow {
  key: string;
  label: string;
  value: ReactNode;
  missing?: boolean;
  /** make the row editable: the link text is "Change" (or "Add" when the answer is missing) */
  onChange?: () => void;
}

export function SummaryList({ rows }: { rows: SummaryRow[] }) {
  return (
    <dl className="ap-sum">
      {rows.map((r) => (
        <div key={r.key} className={r.missing ? 'miss' : ''}>
          <dt>{r.label}</dt>
          <dd>{r.missing ? <span className="ap-missing">Not provided</span> : r.value}</dd>
          <dd className="act">
            {r.onChange ? (
              <button type="button" className="linkbtn" onClick={r.onChange}>
                {r.missing ? 'Add' : 'Change'}
                <span className="sr-only"> {r.label.toLowerCase()}</span>
              </button>
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

const DOB_FMT = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
export const fmtDob = (dob: string): string => (dob ? DOB_FMT.format(new Date(`${dob}T00:00:00Z`)) : '');
/** +91 98765 01234 */
export const showPhone = (e164: string | null, raw: string): string => {
  const n = e164 ?? raw;
  const m = /^\+91(\d{5})(\d{5})$/.exec(n);
  return m ? `+91 ${m[1]} ${m[2]}` : n;
};

export function summaryRows(d: Draft, o: { hasPhoto: boolean; photo: ReactNode; declared: boolean; go?: (s: 'personal' | 'category' | 'access' | 'districts' | 'posts' | 'photo' | 'declaration') => void }): SummaryRow[] {
  const go = (s: 'personal' | 'category' | 'access' | 'districts' | 'posts' | 'photo' | 'declaration') => (o.go ? () => o.go!(s) : undefined);
  const phone = normalizePhone(d.phone);
  const needs = [d.groundFloor ? 'Ground-floor seat' : null, d.scribe ? 'Scribe' : null].filter(Boolean).join(', ');
  const dist = d.districts.filter(Boolean);
  return [
    { key: 'name', label: 'Full name', value: d.name.trim(), missing: !d.name.trim(), onChange: go('personal') },
    { key: 'dob', label: 'Date of birth', value: fmtDob(d.dob), missing: !d.dob, onChange: go('personal') },
    { key: 'phone', label: 'Mobile number', value: <span className="mono">{showPhone(phone, d.phone)}</span>, missing: !d.phone.trim(), onChange: go('personal') },
    { key: 'email', label: 'Email address', value: d.email.trim(), missing: !d.email.trim(), onChange: go('personal') },
    { key: 'category', label: 'Category', value: d.category ? `${categoryLabel(d.category)} (${d.category})` : '', missing: !d.category, onChange: go('category') },
    { key: 'waiver', label: 'Fee waiver', value: d.waive ? `${waiverLabel(d.waiverCategory)}, certificate ${d.certificateNo.trim()}` : 'Not claimed', missing: d.waive && (!d.waiverCategory || !d.certificateNo.trim()), onChange: go('category') },
    { key: 'access', label: 'Access arrangements', value: needs || 'None requested', onChange: go('access') },
    {
      key: 'districts',
      label: 'District preferences',
      value: (
        <ol className="ap-ol">
          {dist.map((c) => (
            <li key={c}>{districtName(c)}</li>
          ))}
        </ol>
      ),
      missing: dist.length === 0,
      onChange: go('districts'),
    },
    {
      key: 'posts',
      label: 'Post preferences',
      value: (
        <ol className="ap-ol">
          {d.posts.map((id) => (
            <li key={id}>{postTitle(id)}</li>
          ))}
        </ol>
      ),
      missing: d.posts.length === 0,
      onChange: go('posts'),
    },
    { key: 'photo', label: 'Photograph', value: o.photo, missing: !o.hasPhoto, onChange: go('photo') },
    { key: 'declaration', label: 'Declaration', value: 'Confirmed: the information is true and complete', missing: !o.declared, onChange: go('declaration') },
  ];
}
