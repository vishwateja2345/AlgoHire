/* The two clocks of the web app, kept free of anything browser-only so they can be tested on their own.
   Server time: countdowns must agree with the server, not with a phone that is two minutes slow. Every response
   carries a `Date` header; we keep the offset (and ignore sub-1.5 s jitter, the header has 1 s resolution).
   Exam time: the examination has a clock of its own that an operator can move in a rehearsal, and every timestamp the services send is on it. */
let serverOffsetMs = 0;
let offsetKnown = false;
export const serverNow = (): number => Date.now() + serverOffsetMs;
export const setServerOffset = (ms: number): void => {
  serverOffsetMs = ms;
  offsetKnown = true;
};
export function noteServerDate(h: string | null): void {
  if (!h) return;
  const t = Date.parse(h);
  if (Number.isNaN(t)) return;
  const next = t + 500 - Date.now();
  if (!offsetKnown || Math.abs(next - serverOffsetMs) > 1500) setServerOffset(next);
}

/* `examSkewMs` is how far the exam clock is from the server's wall clock (zero in real operation); pages feed in whatever authoritative "now" they receive. */
let examSkewMs = 0;
export const examSkew = (): number => examSkewMs;
/** The exam clock as of this instant (ms). */
export const examNowMs = (): number => serverNow() + examSkewMs;
/** Remember an authoritative exam-clock instant (an `asOf` / `now` field, an exam answer). */
export function noteExamNow(at: string | number | null | undefined): void {
  const t = typeof at === 'number' ? at : at ? Date.parse(at) : NaN;
  if (Number.isFinite(t)) examSkewMs = t - serverNow();
}
