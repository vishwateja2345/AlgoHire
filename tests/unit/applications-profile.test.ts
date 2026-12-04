import { describe, expect, it } from 'vitest';
import { DISTRICTS } from '@ph/contracts';
import { DraftProfileSchema, MAX_POST_PREFS, POST_IDS, dobProblem, maskName, maskPhone, normalizeDraft, normalizePhone, validateForSubmit } from '../../services/applications/profile';
import { isCalendarDate } from '../../services/applications/dates';

const TODAY = '2026-12-05';
const parse = (v: unknown) => DraftProfileSchema.safeParse(v);
const issuePaths = (v: unknown): string[] => {
  const r = parse(v);
  return r.success ? [] : r.error.issues.map((i) => i.path.join('.'));
};
const complete = () => ({
  name: 'Venkata Teja',
  dob: '1999-05-17',
  phone: '9876543210',
  email: 'Teja@Example.Test',
  category: 'OBC',
  needs: { groundFloor: true, scribe: false },
  districtPrefs: ['D01', 'D02', 'D03'],
  postPrefs: ['dept-01-P1', 'dept-02-P2'],
});

describe('district preferences', () => {
  it('accepts 1..3 distinct valid district codes, in order', () => {
    expect(parse({ districtPrefs: ['D07'] }).success).toBe(true);
    expect(parse({ districtPrefs: ['D30', 'D01', 'D15'] }).success).toBe(true);
    expect(parse({ districtPrefs: [] }).success).toBe(true); // a draft may still be empty
  });

  it('rejects duplicates, more than three, unknown and malformed codes', () => {
    expect(issuePaths({ districtPrefs: ['D01', 'D01'] })).toContain('districtPrefs');
    expect(issuePaths({ districtPrefs: ['D01', 'D02', 'D03', 'D04'] })).toContain('districtPrefs');
    expect(issuePaths({ districtPrefs: ['D31'] })).toEqual(['districtPrefs.0']);
    expect(issuePaths({ districtPrefs: ['d01'] })).toEqual(['districtPrefs.0']);
    expect(issuePaths({ districtPrefs: ['Tirupati'] })).toEqual(['districtPrefs.0']);
    expect(issuePaths({ districtPrefs: 'D01' })).toEqual(['districtPrefs']);
  });

  it('knows exactly the 30 districts of the contract', () => {
    for (const d of DISTRICTS) expect(parse({ districtPrefs: [d.code] }).success).toBe(true);
    expect(DISTRICTS).toHaveLength(30);
  });

  it('submit needs between one and three', () => {
    const none = validateForSubmit({ ...complete(), districtPrefs: [] }, TODAY);
    expect(none.ok).toBe(false);
    expect(!none.ok && none.issues.map((i) => i.path)).toContain('districtPrefs');
  });
});

describe('post preferences', () => {
  it('are the 80 conventional post ids, distinct, at most ten', () => {
    expect(POST_IDS).toHaveLength(80);
    expect(parse({ postPrefs: ['dept-01-P1', 'dept-40-P2'] }).success).toBe(true);
    expect(issuePaths({ postPrefs: ['dept-41-P1'] })).toEqual(['postPrefs.0']);
    expect(issuePaths({ postPrefs: ['dept-01-P3'] })).toEqual(['postPrefs.0']);
    expect(issuePaths({ postPrefs: ['dept-01-P1', 'dept-01-P1'] })).toContain('postPrefs');
    expect(issuePaths({ postPrefs: POST_IDS.slice(0, MAX_POST_PREFS + 1) })).toContain('postPrefs');
    expect(parse({ postPrefs: POST_IDS.slice(0, MAX_POST_PREFS) }).success).toBe(true);
  });
});

describe('date of birth', () => {
  it('accepts real past dates, including 29 February of a leap year', () => {
    for (const d of ['1999-05-17', '2000-02-29', '1940-01-01', TODAY]) expect(dobProblem(d, TODAY), d).toBeNull();
  });

  it('rejects impossible calendar dates, the future and the implausibly old', () => {
    expect(dobProblem('2001-02-29', TODAY)).toMatch(/real calendar date/);
    expect(dobProblem('1999-13-01', TODAY)).toMatch(/real calendar date/);
    expect(dobProblem('1999-04-31', TODAY)).toMatch(/real calendar date/);
    expect(dobProblem('2026-12-06', TODAY)).toMatch(/future/);
    expect(dobProblem('1939-12-31', TODAY)).toMatch(/before 1940/);
  });

  it('depends on the supplied exam date, not on the machine clock', () => {
    expect(dobProblem('2026-06-01', '2026-05-01')).toMatch(/future/);
    expect(dobProblem('2026-06-01', '2026-07-01')).toBeNull();
  });

  it('the schema insists on the YYYY-MM-DD shape', () => {
    for (const bad of ['17/05/1999', '1999-5-7', '19990517', 'yesterday', '']) expect(issuePaths({ dob: bad }), bad).toEqual(['dob']);
    expect(isCalendarDate('0099-01-01')).toBe(false);
  });
});

describe('needs', () => {
  it('are two real booleans', () => {
    expect(parse({ needs: { groundFloor: true, scribe: false } }).success).toBe(true);
    expect(issuePaths({ needs: { groundFloor: 'yes', scribe: false } })).toEqual(['needs.groundFloor']);
    expect(issuePaths({ needs: { groundFloor: true } })).toEqual(['needs.scribe']);
    expect(issuePaths({ needs: true })).toEqual(['needs']);
  });

  it('default to "none" at submit time when never given', () => {
    const { needs, ...rest } = complete();
    void needs;
    const res = validateForSubmit(rest, TODAY);
    expect(res.ok && res.profile.needs).toEqual({ groundFloor: false, scribe: false });
  });
});

describe('other fields', () => {
  it('category is one of GEN, OBC, SC, ST, EWS', () => {
    for (const c of ['GEN', 'OBC', 'SC', 'ST', 'EWS']) expect(parse({ category: c }).success).toBe(true);
    for (const c of ['gen', 'BC', 'XX', '']) expect(issuePaths({ category: c }), c).toEqual(['category']);
  });

  it('waiver claim: BPL / PWD / EX_SERVICEMAN with a certificate number', () => {
    for (const c of ['BPL', 'PWD', 'EX_SERVICEMAN']) expect(parse({ waiverClaim: { category: c, certificateNo: 'ABC-1' } }).success).toBe(true);
    expect(issuePaths({ waiverClaim: { category: 'LOTTERY', certificateNo: 'ABC-1' } })).toEqual(['waiverClaim.category']);
    expect(issuePaths({ waiverClaim: { category: 'BPL', certificateNo: 'x' } })).toEqual(['waiverClaim.certificateNo']);
    expect(parse({ waiverClaim: null }).success).toBe(true);
  });

  it('e-mail must look like one', () => {
    expect(parse({ email: 'a@b.co' }).success).toBe(true);
    for (const e of ['nope', 'a@', '@b.co', 'a b@c.d']) expect(issuePaths({ email: e }), e).toEqual(['email']);
  });
});

describe('normalisation', () => {
  it('cleans names, e-mails and phones', () => {
    const { patch, issues } = normalizeDraft(parse(complete()).data!, TODAY);
    expect(issues).toEqual([]);
    expect(patch).toMatchObject({ name: 'Venkata Teja', email: 'teja@example.test', phone: '+919876543210' });
    expect(normalizeDraft({ name: '  Asha   Rao ' }, TODAY).patch.name).toBe('Asha Rao');
  });

  it('phone numbers: Indian 10 digits, with country code, international; nothing else', () => {
    expect(normalizePhone('9876543210')).toBe('+919876543210');
    expect(normalizePhone(' 98765 43210 ')).toBe('+919876543210');
    expect(normalizePhone('(98765) 43210')).toBe('+919876543210');
    expect(normalizePhone('+91 98765-43210')).toBe('+919876543210');
    expect(normalizePhone('919876543210')).toBe('+919876543210');
    expect(normalizePhone('+1 415 555 2671')).toBe('+14155552671');
    for (const bad of ['12345', 'call me', '+91', '98765432101234567', '']) expect(normalizePhone(bad), bad).toBeNull();
    expect(normalizeDraft({ phone: '12345678' }, TODAY).issues.map((i) => i.path)).toEqual(['phone']);
  });

  it('reports date problems against the supplied date', () => {
    expect(normalizeDraft({ dob: '2031-01-01' }, TODAY).issues[0]).toMatchObject({ path: 'dob', message: expect.stringMatching(/future/) });
  });

  it('a null clears a field; an omitted field is not touched', () => {
    const r = normalizeDraft({ waiverClaim: null, phone: null, name: 'Ab' }, TODAY);
    expect(r.clear.sort()).toEqual(['phone', 'waiverClaim']);
    expect(r.patch).toEqual({ name: 'Ab' });
    expect(normalizeDraft({}, TODAY)).toEqual({ patch: {}, clear: [], issues: [] });
  });
});

describe('validation at submit time', () => {
  it('passes a complete profile and returns it normalised, with no waiver claim by default', () => {
    const res = validateForSubmit(complete(), TODAY);
    expect(res.ok).toBe(true);
    expect(res.ok && res.profile).toEqual({
      name: 'Venkata Teja',
      dob: '1999-05-17',
      phone: '+919876543210',
      email: 'teja@example.test',
      category: 'OBC',
      needs: { groundFloor: true, scribe: false },
      districtPrefs: ['D01', 'D02', 'D03'],
      postPrefs: ['dept-01-P1', 'dept-02-P2'],
      waiverClaim: null,
    });
  });

  it('lists every missing field at once', () => {
    const res = validateForSubmit({ name: 'Only A Name' }, TODAY);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.issues.map((i) => i.path).sort()).toEqual(['category', 'districtPrefs', 'dob', 'email', 'phone', 'postPrefs']);
    expect(validateForSubmit(undefined, TODAY).ok).toBe(false);
  });

  it('keeps a waiver claim for the payments service', () => {
    const res = validateForSubmit({ ...complete(), waiverClaim: { category: 'PWD', certificateNo: ' PWD-77 ' } }, TODAY);
    expect(res.ok && res.profile.waiverClaim).toEqual({ category: 'PWD', certificateNo: 'PWD-77' });
  });

  it('re-checks the date of birth against the submit-time date', () => {
    expect(validateForSubmit({ ...complete(), dob: '2026-12-01' }, '2026-11-01').ok).toBe(false);
  });

  it('treats stored garbage as invalid instead of crashing', () => {
    expect(validateForSubmit({ districtPrefs: 'D01', needs: 7 }, TODAY).ok).toBe(false);
  });
});

describe('helpdesk masking', () => {
  it('names keep only each word\'s first letter', () => {
    expect(maskName('Venkata Teja')).toBe('V*** T***');
    expect(maskName('  Asha   Rao  ')).toBe('A*** R***');
    expect(maskName('Madhavi')).toBe('M***');
    expect(maskName('Ágnes Örs')).toBe('Á*** Ö***');
    expect(maskName('')).toBe('');
  });

  it('phones keep the country code and the last four digits', () => {
    expect(maskPhone('+919876543210')).toBe('+91******3210');
    expect(maskPhone('9876543210')).toBe('******3210');
    expect(maskPhone('+14155552671')).toBe('+1******2671');
    expect(maskPhone('123')).toBe('***');
    expect(maskPhone('+919876543210')).not.toContain('98765');
  });
});
