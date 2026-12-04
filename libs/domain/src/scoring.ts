/**
 * Pure marking rules (no I/O). Shared by the scoring service, the keys service (objection notes),
 * the scenario oracles and the tests.
 *
 * Marks are integers in HUNDREDTHS (+100 / -25 / 0) so every sum is exact.
 *
 * Decisions (documented because they are easy to get wrong):
 *  - correct +1, wrong -0.25, blank 0 (the `marking` argument carries the numbers).
 *  - a DROPPED question (key entry "!") gives EVERYONE the full "correct" marks, whatever they marked,
 *    including blank and multi-marked. It is counted as `bonus`, never as correct/wrong/blank, so the
 *    four counters partition the paper and "fewer wrong answers" tie-breaks ignore dropped questions.
 *  - a question with several correct answers ("AC") accepts any of them.
 *  - a multi-marked bubble ("*") counts as BLANK: the machine cannot tell which answer was meant, and
 *    guessing in either direction would be unfair to the candidate or to the others.
 *  - any response character that is not a letter is blank ("-", "*", spaces...). Strict validation of
 *    what a sheet may contain belongs to ingestion ({@link validateResponses}); scoring is a total function.
 */

export interface Marking {
  correct: number;
  wrong: number;
  blank: number;
}

export const DEFAULT_MARKING: Marking = Object.freeze({ correct: 100, wrong: -25, blank: 0 });

/** Key entry meaning "question dropped: everybody gets the marks". */
export const DROPPED = '!';
/** Response character: not attempted. */
export const BLANK = '-';
/** Response character: more than one bubble filled. Scored as blank. */
export const MULTI_MARKED = '*';

/** C correct, W wrong, B blank (or multi-marked), D dropped (bonus). */
export type Outcome = 'C' | 'W' | 'B' | 'D';

export interface ScoreResult {
  rawX100: number;
  correct: number;
  wrong: number;
  blank: number;
  bonus: number;
  /** one character per question, see {@link Outcome} */
  outcome: string;
}

/** Upper-cased letter code of response character `i`, or 0 when the question was not answered. */
function answerCode(resp: string, i: number): number {
  let c = resp.charCodeAt(i);
  if (Number.isNaN(c)) return 0; // shorter than the key: missing = blank
  if (c >= 97 && c <= 122) c -= 32;
  return c >= 65 && c <= 90 ? c : 0;
}

/** Outcome of one question. `keyEntry` is "B", "AC" (any accepted) or "!" (dropped). */
export function questionOutcome(response: string, keyEntry: string): Outcome {
  if (keyEntry === DROPPED) return 'D';
  const c = answerCode(response, 0);
  if (c === 0) return 'B';
  return keyEntry.includes(String.fromCharCode(c)) ? 'C' : 'W';
}

export function pointsOf(outcome: Outcome | string, marking: Marking = DEFAULT_MARKING): number {
  switch (outcome) {
    case 'C':
    case 'D':
      return marking.correct;
    case 'W':
      return marking.wrong;
    default:
      return marking.blank;
  }
}

/** Raw marks implied by an outcome string (used to cross-check stored scores). */
export function rawFromOutcome(outcome: string, marking: Marking = DEFAULT_MARKING): number {
  let raw = 0;
  for (let i = 0; i < outcome.length; i++) raw += pointsOf(outcome[i]!, marking);
  return raw;
}

/**
 * Scores one sheet. `responses[i]` is the answer to question i+1 ('A'..'D', '-' blank, '*' multi-marked),
 * `keyAnswers[i]` the accepted answers of question i+1. Missing trailing responses are blank; extra
 * trailing responses are ignored (ingestion rejects such sheets before they get here).
 */
export function scoreSheet(responses: string, keyAnswers: readonly string[], marking: Marking = DEFAULT_MARKING): ScoreResult {
  let correct = 0;
  let wrong = 0;
  let blank = 0;
  let bonus = 0;
  const out: string[] = new Array(keyAnswers.length);
  for (let i = 0; i < keyAnswers.length; i++) {
    const key = keyAnswers[i]!;
    let o: Outcome;
    if (key === DROPPED) {
      o = 'D';
      bonus++;
    } else {
      const c = answerCode(responses, i);
      if (c === 0) {
        o = 'B';
        blank++;
      } else if (key.includes(String.fromCharCode(c))) {
        o = 'C';
        correct++;
      } else {
        o = 'W';
        wrong++;
      }
    }
    out[i] = o;
  }
  return {
    rawX100: (correct + bonus) * marking.correct + wrong * marking.wrong + blank * marking.blank,
    correct,
    wrong,
    blank,
    bonus,
    outcome: out.join(''),
  };
}

/** Canonical form of a key entry: "!" or the accepted letters, upper-case, unique, sorted ("CA" -> "AC"). */
export function canonicalKeyEntry(raw: string): string {
  const t = raw.trim();
  if (t === DROPPED) return DROPPED;
  return [...new Set(t.toUpperCase().split(''))].sort().join('');
}

/** null when `raw` is a legal key entry for these options, otherwise the reason. */
export function validateKeyEntry(raw: string, options: readonly string[]): string | null {
  const t = raw.trim();
  if (t === DROPPED) return null;
  if (t.length === 0) return 'empty key entry';
  const letters = t.toUpperCase().split('');
  if (new Set(letters).size !== letters.length) return `duplicate option in "${raw}"`;
  for (const l of letters) if (!options.includes(l)) return `"${l}" is not one of the options ${options.join('')}`;
  return null;
}

/** null when a sheet's responses can be scored, otherwise the reason. Only options, '-' and '*' are legal. */
export function validateResponses(responses: string, questions: number, options: readonly string[]): string | null {
  if (responses.length !== questions) return `expected ${questions} responses, got ${responses.length}`;
  for (let i = 0; i < responses.length; i++) {
    const ch = responses[i]!;
    if (ch !== BLANK && ch !== MULTI_MARKED && !options.includes(ch)) return `question ${i + 1}: illegal response "${ch}"`;
  }
  return null;
}

export type KeyChangeKind = 'ANSWER_CHANGED' | 'ALTERNATE_ACCEPTED' | 'DROPPED';

export interface KeyDiffEntry {
  q: number;
  kind: KeyChangeKind;
  before: string;
  after: string;
}

const acceptedSet = (entry: string): Set<string> => new Set(entry === DROPPED ? [] : entry.split(''));

/**
 * What changed between two key versions of the same paper (1-based `q`).
 *  DROPPED            the question is now "!" (it was not before)
 *  ALTERNATE_ACCEPTED every previously accepted answer is still accepted and at least one more is
 *  ANSWER_CHANGED     anything else (different answer, alternate removed, un-dropped)
 */
export function diffKeys(prev: readonly string[], next: readonly string[]): KeyDiffEntry[] {
  if (prev.length !== next.length) throw new RangeError(`key length differs: ${prev.length} vs ${next.length}`);
  const out: KeyDiffEntry[] = [];
  for (let i = 0; i < prev.length; i++) {
    const before = prev[i]!;
    const after = next[i]!;
    if (before === after) continue;
    let kind: KeyChangeKind;
    if (after === DROPPED) kind = 'DROPPED';
    else if (before !== DROPPED) {
      const b = acceptedSet(before);
      const a = acceptedSet(after);
      kind = [...b].every((x) => a.has(x)) && a.size > b.size ? 'ALTERNATE_ACCEPTED' : 'ANSWER_CHANGED';
    } else kind = 'ANSWER_CHANGED';
    out.push({ q: i + 1, kind, before, after });
  }
  return out;
}

export interface ExplainReason extends KeyDiffEntry {
  /** what this candidate marked: A..D, '-' blank, '*' multi-marked */
  yourAnswer: string;
  /** change of this candidate's marks caused by this question (never 0 in explainChange output) */
  deltaX100: number;
}

/**
 * Why one candidate's raw marks moved when the key moved: one reason per changed question that
 * actually changed THIS candidate's marks (a key change that leaves your marks as they were is not a
 * reason). The deltas sum exactly to scoreSheet(next).rawX100 - scoreSheet(prev).rawX100.
 */
export function explainChange(responses: string, prevKey: readonly string[], nextKey: readonly string[], marking: Marking = DEFAULT_MARKING): ExplainReason[] {
  const reasons: ExplainReason[] = [];
  for (const d of diffKeys(prevKey, nextKey)) {
    const mark = responses.charAt(d.q - 1);
    const delta = pointsOf(questionOutcome(mark, d.after), marking) - pointsOf(questionOutcome(mark, d.before), marking);
    if (delta === 0) continue;
    const c = answerCode(responses, d.q - 1);
    reasons.push({ ...d, yourAnswer: c === 0 ? (mark === MULTI_MARKED ? MULTI_MARKED : BLANK) : String.fromCharCode(c), deltaX100: delta });
  }
  return reasons;
}

/** Human sentence for a key change ("Q17 key changed from B to C"). */
export function describeKeyChange(d: KeyDiffEntry): string {
  switch (d.kind) {
    case 'DROPPED':
      return `Q${d.q} was dropped (key was ${d.before}); every candidate gets the marks`;
    case 'ALTERNATE_ACCEPTED':
      return `Q${d.q} now also accepts ${[...acceptedSet(d.after)].filter((x) => !acceptedSet(d.before).has(x)).join('/')} (key ${d.before} -> ${d.after})`;
    default:
      return `Q${d.q} key changed from ${d.before === DROPPED ? 'dropped' : d.before} to ${d.after}`;
  }
}
