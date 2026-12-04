import { describe, expect, it } from 'vitest';
import { CandidateRecord, DISTRICTS } from '@ph/contracts';
import { uuidv5 } from '@ph/kernel';
import { AVATAR_COUNT, candidateIdOf, generateApplicant, generateChunk, rngFor, toCandidateRecord } from '../../services/applications/generator';
import type { SeedSpec } from '../../services/applications/generator';
import { isCalendarDate } from '../../services/applications/dates';
import { POST_IDS } from '../../services/applications/profile';
import { rollNoOf } from '../../services/applications/rolls';

const ALL = DISTRICTS.map((d) => d.code);
const avatars = Array.from({ length: AVATAR_COUNT }, (_, n) => ({ key: `seed/avatar-${n}.png`, sha256: `sha-${n}`.padEnd(64, '0') }));
const WINDOW = { startMs: Date.parse('2026-10-01T00:00:00Z'), endMs: Date.parse('2026-11-12T18:29:59Z') };
const spec = (over: Partial<SeedSpec> = {}): SeedSpec => ({ examId: 'exam-a', seed: 'exam-a', needsRate: 0.03, waiverRate: 0.08, districts: ALL, window: WINDOW, avatars, ...over });

describe('seeded applicant generator', () => {
  it('is deterministic: the same inputs give identical people, however they are generated', () => {
    const a = generateChunk(spec(), 0, 300);
    const b = generateChunk(spec(), 0, 300);
    expect(b).toEqual(a);
    expect(generateChunk(spec(), 100, 50)).toEqual(a.slice(100, 150)); // a slice equals the same indices generated in one go
    expect(generateApplicant(spec(), 123)).toEqual(a[123]);
  });

  it('a different seed gives different people (same ids, different attributes)', () => {
    const a = generateChunk(spec({ seed: 'one' }), 0, 300);
    const b = generateChunk(spec({ seed: 'two' }), 0, 300);
    expect(a.map((x) => x.candidateId)).toEqual(b.map((x) => x.candidateId)); // ids depend on the exam and the index only
    const differing = a.filter((x, i) => x.profile.name !== b[i]!.profile.name || x.profile.dob !== b[i]!.profile.dob).length;
    expect(differing).toBeGreaterThan(290);
    expect(JSON.stringify(a)).not.toEqual(JSON.stringify(b));
  });

  it('candidate ids are uuidv5(`<examId>:cand:<i>`) and roll numbers are rollNoOf(i + 1)', () => {
    const rows = generateChunk(spec(), 1000, 5);
    rows.forEach((r, k) => {
      expect(r.candidateId).toBe(uuidv5(`exam-a:cand:${1000 + k}`));
      expect(r.candidateId).toBe(candidateIdOf('exam-a', 1000 + k));
      expect(r.candidateId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(r.rollNo).toBe(rollNoOf(1001 + k));
      expect(r.rollSeq).toBe(1001 + k);
    });
    expect(generateApplicant(spec({ examId: 'exam-b' }), 0).candidateId).not.toBe(generateApplicant(spec(), 0).candidateId);
    expect(generateApplicant(spec(), 0).rollNo).toBe('SG26000001');
  });

  const sample = generateChunk(spec({ needsRate: 0.2, waiverRate: 0.1 }), 0, 4000);

  it('every record validates against the contract and carries plausible data', () => {
    for (const a of sample) {
      const rec = toCandidateRecord(a);
      CandidateRecord.parse(rec);
      expect(rec.name).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/); // two words: the helpdesk mask is "X*** Y***"
      expect(rec.email).toBe(`cand${a.index}@example.test`);
      expect(rec.phone).toMatch(/^\+915\d{9}$/); // 5 is no valid Indian mobile prefix: never a real person's number
      expect(isCalendarDate(rec.dob)).toBe(true);
      expect(rec.dob >= '1995-01-01' && rec.dob <= '2005-12-31').toBe(true);
      expect(['GEN', 'OBC', 'SC', 'ST', 'EWS']).toContain(rec.category);
      expect(rec.photo).toMatchObject({ version: 1 });
      expect(avatars.map((x) => x.key)).toContain(rec.photo.key);
    }
  });

  it('date of birth covers the whole 1995-2005 range', () => {
    const dobs = sample.map((a) => a.profile.dob).sort();
    expect(dobs[0]! < '1995-03-01').toBe(true);
    expect(dobs[dobs.length - 1]! > '2005-10-01').toBe(true);
    expect(new Set(sample.map((a) => a.profile.dob.slice(0, 4))).size).toBe(11);
  });

  it('category weights are roughly GEN 40 / OBC 30 / SC 15 / ST 5 / EWS 10', () => {
    const share = (c: string) => sample.filter((a) => a.profile.category === c).length / sample.length;
    expect(share('GEN')).toBeGreaterThan(0.36);
    expect(share('GEN')).toBeLessThan(0.44);
    expect(share('OBC')).toBeGreaterThan(0.26);
    expect(share('OBC')).toBeLessThan(0.34);
    expect(share('SC')).toBeGreaterThan(0.12);
    expect(share('ST')).toBeGreaterThan(0.03);
    expect(share('ST')).toBeLessThan(0.07);
    expect(share('EWS')).toBeGreaterThan(0.08);
  });

  it('needs follow the rate, and every scribe belongs to a needy candidate', () => {
    const needy = sample.filter((a) => a.profile.needs.groundFloor || a.profile.needs.scribe);
    expect(needy.length / sample.length).toBeGreaterThan(0.17);
    expect(needy.length / sample.length).toBeLessThan(0.23);
    const scribes = sample.filter((a) => a.profile.needs.scribe);
    expect(scribes.length).toBeGreaterThan(0);
    expect(scribes.length).toBeLessThan(needy.length);
    expect(scribes.every((a) => needy.includes(a))).toBe(true);
    expect(generateChunk(spec({ needsRate: 0 }), 0, 500).some((a) => a.profile.needs.groundFloor || a.profile.needs.scribe)).toBe(false);
    expect(generateChunk(spec({ needsRate: 1 }), 0, 500).every((a) => a.profile.needs.groundFloor || a.profile.needs.scribe)).toBe(true);
  });

  it('waivers follow the rate and carry a claim', () => {
    const waived = sample.filter((a) => a.waived);
    expect(waived.length / sample.length).toBeGreaterThan(0.08);
    expect(waived.length / sample.length).toBeLessThan(0.12);
    for (const a of waived) expect(a.profile.waiverClaim).toMatchObject({ category: expect.stringMatching(/^(BPL|PWD|EX_SERVICEMAN)$/) });
    for (const a of sample.filter((x) => !x.waived)) expect(a.profile.waiverClaim).toBeNull();
    expect(generateChunk(spec({ waiverRate: 0 }), 0, 300).some((a) => a.waived)).toBe(false);
    expect(generateChunk(spec({ waiverRate: 1 }), 0, 300).every((a) => a.waived)).toBe(true);
  });

  it('three distinct valid district preferences, mostly from a home cluster', () => {
    let clustered = 0;
    for (const a of sample) {
      const p = a.profile.districtPrefs;
      expect(p).toHaveLength(3);
      expect(new Set(p).size).toBe(3);
      for (const d of p) expect(ALL).toContain(d);
      const idx = p.map((d) => ALL.indexOf(d));
      if (idx.some((start) => idx.every((i) => (i - start + 30) % 30 < 5))) clustered++; // all three fit a window of five neighbouring districts
    }
    expect(clustered / sample.length).toBeGreaterThan(0.25); // uniform choice would put this near 0.01
  });

  it('respects a restricted district list (even a single district)', () => {
    for (const a of generateChunk(spec({ districts: ['D03', 'D04', 'D05', 'D06'] }), 0, 500)) {
      expect(a.profile.districtPrefs).toHaveLength(3);
      for (const d of a.profile.districtPrefs) expect(['D03', 'D04', 'D05', 'D06']).toContain(d);
    }
    expect(generateApplicant(spec({ districts: ['D09', 'D10'] }), 5).profile.districtPrefs.slice().sort()).toEqual(['D09', 'D10']);
    expect(generateApplicant(spec({ districts: ['D09'] }), 5).profile.districtPrefs).toEqual(['D09']);
  });

  it('one to three distinct post preferences out of the 80 posts', () => {
    const sizes = new Set<number>();
    for (const a of sample) {
      const p = a.profile.postPrefs;
      sizes.add(p.length);
      expect(p.length).toBeGreaterThanOrEqual(1);
      expect(p.length).toBeLessThanOrEqual(3);
      expect(new Set(p).size).toBe(p.length);
      for (const x of p) expect(POST_IDS).toContain(x);
    }
    expect([...sizes].sort()).toEqual([1, 2, 3]);
    expect(new Set(sample.flatMap((a) => a.profile.postPrefs)).size).toBe(80); // every post is somebody's choice
  });

  it('submission times are spread over the application window, by index', () => {
    const times = sample.map((a) => Date.parse(a.submittedAt));
    expect(Math.min(...times)).toBeGreaterThanOrEqual(WINDOW.startMs);
    expect(Math.max(...times)).toBeLessThanOrEqual(WINDOW.endMs);
    const buckets = new Array(10).fill(0);
    for (const t of times) buckets[Math.min(9, Math.floor(((t - WINDOW.startMs) / (WINDOW.endMs - WINDOW.startMs)) * 10))]++;
    for (const b of buckets) expect(b / times.length).toBeGreaterThan(0.06);
    const inverted = generateApplicant(spec({ window: { startMs: WINDOW.endMs, endMs: WINDOW.startMs } }), 3);
    expect(Date.parse(inverted.submittedAt)).toBeGreaterThanOrEqual(WINDOW.startMs); // a defaulted, inverted window still works
  });

  it('photos are spread over all 32 avatars', () => {
    expect(new Set(sample.map((a) => a.photo.key)).size).toBe(AVATAR_COUNT);
  });

  it('random streams of different indices never start from the same state', () => {
    const firsts = new Set<number>();
    for (let i = 0; i < 100_000; i++) firsts.add(rngFor('seed', i).int(0, 0x7fffffff));
    expect(firsts.size).toBeGreaterThan(99_000); // 31-bit samples of distinct streams: only birthday collisions
  });

  it('names are varied', () => {
    expect(new Set(sample.map((a) => a.profile.name)).size).toBeGreaterThan(3500);
  });
});
