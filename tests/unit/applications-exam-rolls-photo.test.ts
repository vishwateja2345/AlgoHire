import { describe, expect, it } from 'vitest';
import { PNG } from 'pngjs';
import { rollNoOf } from '@ph/contracts';
import { addDays, dateOfIso, isCalendarDate, istInstantMs } from '../../services/applications/dates';
import { buildExam, defaultClosesAtMs, defaultShifts, examCreatedPayload, firstShiftStartMs, slugify, windowState } from '../../services/applications/exam';
import { ROLL_PREFIX, isRollNo, rollSeqOf } from '../../services/applications/rolls';
import { MAX_PHOTO_BYTES, detectImage, photoKey } from '../../services/applications/photo';
import { buildAvatars, ensureAvatars, renderAvatar } from '../../services/applications/avatars';
import { AVATAR_COUNT } from '../../services/applications/generator';
import { eventTable } from '@ph/contracts';

describe('roll numbers', () => {
  it('format: SG26 + six zero-padded digits, growing past 999,999', () => {
    expect(ROLL_PREFIX).toBe('SG26');
    expect(rollNoOf(1)).toBe('SG26000001');
    expect(rollNoOf(900_000)).toBe('SG26900000');
    expect(rollNoOf(999_999)).toBe('SG26999999');
    expect(rollNoOf(1_000_000)).toBe('SG261000000');
  });

  it('rollSeqOf is the exact inverse of rollNoOf', () => {
    for (const n of [1, 2, 9, 10, 999_999, 1_000_000, 1_234_567, 2_147_483_647]) expect(rollSeqOf(rollNoOf(n)), String(n)).toBe(n);
  });

  it('refuses anything that is not a roll number', () => {
    for (const bad of ['', 'SG26', 'SG2600001', 'sg26000001', 'XX26000001', 'SG26000000', 'SG26-00001', 'SG26000001 ', 'SG2699999999999', '0000000001']) expect(rollSeqOf(bad), bad).toBeNull();
    expect(isRollNo('SG26000042')).toBe(true);
    expect(isRollNo('nope')).toBe(false);
  });

  it('roll numbers sort numerically by their sequence, not as strings, past a million', () => {
    const lexical = [rollNoOf(999_999), rollNoOf(1_000_000)].sort();
    expect(lexical[0]).toBe(rollNoOf(1_000_000)); // the string order is wrong...
    expect(rollSeqOf(rollNoOf(999_999))!).toBeLessThan(rollSeqOf(rollNoOf(1_000_000))!); // ...which is why paging keys on the number
  });
});

describe('calendar helpers', () => {
  it('real calendar dates only', () => {
    expect(isCalendarDate('2026-12-12')).toBe(true);
    expect(isCalendarDate('2024-02-29')).toBe(true);
    for (const bad of ['2026-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '26-12-12', '2026-1-1', '']) expect(isCalendarDate(bad), bad).toBe(false);
  });

  it('addDays crosses months, years and leap days', () => {
    expect(addDays('2026-12-12', 1)).toBe('2026-12-13');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-12-12', -30)).toBe('2026-11-12');
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29');
  });

  it('wall-clock times are IST', () => {
    expect(new Date(istInstantMs('2026-12-12', '09:30')).toISOString()).toBe('2026-12-12T04:00:00.000Z');
    expect(new Date(istInstantMs('2026-12-12', '23:59:59')).toISOString()).toBe('2026-12-12T18:29:59.000Z');
    expect(dateOfIso('2026-12-05T04:30:00.000Z')).toBe('2026-12-05');
  });
});

describe('exam definition', () => {
  const NOW = '2026-10-15T05:00:00.000Z';
  const built = (input: Parameters<typeof buildExam>[0]) => {
    const r = buildExam(input, NOW, 'abc123');
    if (!r.ok) throw new Error(JSON.stringify(r.issues));
    return r.exam;
  };

  it('defaults: three shifts, 150 questions, A-D, +100/-25/0, fee 500, objection fee 100, window now .. examDate-30d', () => {
    const e = built({ name: 'Saptagiri Recruitment', shortName: 'SSRB 2026' });
    expect(e.id).toBe('ssrb-2026-abc123');
    expect(e.year).toBe(2026);
    expect(e.config).toEqual({
      examDate: '2026-12-12',
      shifts: [
        { id: 1, label: 'Shift 1', date: '2026-12-12', startTime: '09:30', endTime: '12:30' },
        { id: 2, label: 'Shift 2', date: '2026-12-12', startTime: '14:30', endTime: '17:30' },
        { id: 3, label: 'Shift 3', date: '2026-12-13', startTime: '09:30', endTime: '12:30' },
      ],
      applicationOpensAt: NOW,
      applicationClosesAt: '2026-11-12T18:29:59.000Z',
      feePaise: 50_000,
      objectionFeePaise: 10_000,
      questionsPerShift: 150,
      options: ['A', 'B', 'C', 'D'],
      marking: { correct: 100, wrong: -25, blank: 0 },
    });
  });

  it('shifts and the close follow a custom exam date', () => {
    const e = built({ name: 'Another', shortName: 'AN', examDate: '2027-03-31' });
    expect(e.config.shifts.map((s) => s.date)).toEqual(['2027-03-31', '2027-03-31', '2027-04-01']);
    expect(e.config.applicationClosesAt).toBe(new Date(defaultClosesAtMs('2027-03-31')).toISOString());
    expect(e.config.applicationClosesAt).toBe('2027-03-01T18:29:59.000Z'); // 31 March - 30 days = 1 March, end of day IST
    expect(e.year).toBe(2027);
    expect(defaultShifts('2026-12-31')[2]!.date).toBe('2027-01-01');
  });

  it('explicit values win; custom shifts are sorted and labelled', () => {
    const e = built({
      id: 'my-exam',
      name: 'Mine',
      shortName: 'ME',
      year: 2030,
      feePaise: 1,
      objectionFeePaise: 2,
      applicationOpensAt: '2026-10-01T00:00:00Z',
      applicationClosesAt: '2026-10-31T00:00:00Z',
      shifts: [
        { id: 2, date: '2026-12-20', startTime: '14:00', endTime: '17:00', label: 'Afternoon' },
        { id: 1, date: '2026-12-20', startTime: '09:00', endTime: '12:00' },
      ],
    });
    expect(e).toMatchObject({ id: 'my-exam', year: 2030 });
    expect(e.config).toMatchObject({ examDate: '2026-12-20', feePaise: 1, objectionFeePaise: 2, applicationOpensAt: '2026-10-01T00:00:00.000Z', applicationClosesAt: '2026-10-31T00:00:00.000Z' });
    expect(e.config.shifts).toEqual([
      { id: 1, label: 'Shift 1', date: '2026-12-20', startTime: '09:00', endTime: '12:00' },
      { id: 2, label: 'Afternoon', date: '2026-12-20', startTime: '14:00', endTime: '17:00' },
    ]);
  });

  it('a defaulted window that is already over is accepted (and stays well-formed); an explicit inverted pair is not', () => {
    const late = buildExam({ name: 'Late', shortName: 'LT' }, '2026-12-05T04:30:00.000Z', 'x');
    expect(late.ok).toBe(true);
    if (late.ok) expect(Date.parse(late.exam.config.applicationOpensAt)).toBeLessThan(Date.parse(late.exam.config.applicationClosesAt));
    const bad = buildExam({ name: 'Bad', shortName: 'BD', applicationOpensAt: '2026-10-02T00:00:00Z', applicationClosesAt: '2026-10-01T00:00:00Z' }, NOW, 'x');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues.map((i) => i.path)).toEqual(['applicationClosesAt']);
  });

  it('reports every problem with a path', () => {
    const r = buildExam(
      {
        name: 'Bad',
        shortName: 'BD',
        examDate: '2026-02-30',
        applicationOpensAt: 'tomorrow-ish',
        shifts: [
          { id: 1, date: '2026-12-12', startTime: '12:30', endTime: '09:30' },
          { id: 1, date: '2026-13-12', startTime: '09:30', endTime: '12:30' },
        ],
      },
      NOW,
      'x',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.map((i) => i.path).sort()).toEqual(['applicationOpensAt', 'examDate', 'shifts.0.endTime', 'shifts.1.date', 'shifts.1.id']);
  });

  it('slugs: lower case, hyphens, bounded', () => {
    expect(slugify('SSRB 2026 (Group-IV)')).toBe('ssrb-2026-group-iv');
    expect(slugify('***')).toBe('');
    expect(slugify('x'.repeat(100)).length).toBe(40);
  });

  it('window state follows the instant given', () => {
    const c = { applicationOpensAt: '2026-10-01T00:00:00.000Z', applicationClosesAt: '2026-11-01T00:00:00.000Z' };
    expect(windowState(c, Date.parse('2026-09-30T23:59:59Z'))).toBe('NOT_OPEN');
    expect(windowState(c, Date.parse('2026-10-01T00:00:00Z'))).toBe('OPEN');
    expect(windowState(c, Date.parse('2026-10-31T23:59:59Z'))).toBe('OPEN');
    expect(windowState(c, Date.parse('2026-11-01T00:00:00Z'))).toBe('CLOSED');
  });

  it('the first shift start is the earliest shift, in IST', () => {
    const e = built({ name: 'X', shortName: 'XX' });
    expect(new Date(firstShiftStartMs(e.config)).toISOString()).toBe('2026-12-12T04:00:00.000Z');
  });

  it('the exam.created payload satisfies the contract', () => {
    const e = built({ name: 'X Exam', shortName: 'XX' });
    expect(() => eventTable['exam.created'].schema.parse(examCreatedPayload(e))).not.toThrow();
  });
});

describe('photo detection', () => {
  const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  it('decides by magic bytes', () => {
    expect(detectImage(Buffer.from([...PNG_HEAD, 1, 2, 3]))).toEqual({ ext: 'png', contentType: 'image/png' });
    expect(detectImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]))).toEqual({ ext: 'jpg', contentType: 'image/jpeg' });
    expect(detectImage(Buffer.from([0xff, 0xd8, 0xff, 0xdb]))).toEqual({ ext: 'jpg', contentType: 'image/jpeg' });
  });

  it('refuses everything else, including truncated signatures', () => {
    for (const bad of [Buffer.alloc(0), Buffer.from('GIF89a'), Buffer.from('<svg/>'), Buffer.from('%PDF-1.7'), Buffer.from(PNG_HEAD.slice(0, 7)), Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xd9, 0xff])]) {
      expect(detectImage(bad)).toBeNull();
    }
    expect(detectImage(Buffer.from('image/png'))).toBeNull(); // a Content-Type value is not a signature
  });

  it('keys are versioned per exam and candidate; the limit is 1 MiB', () => {
    expect(photoKey('ex1', 'cand-9', 3, 'jpg')).toBe('ex1/cand-9/v3.jpg');
    expect(MAX_PHOTO_BYTES).toBe(1_048_576);
  });
});

describe('seed avatars', () => {
  it('are 32 distinct, real, deterministic PNGs', () => {
    const a = buildAvatars();
    expect(a).toHaveLength(AVATAR_COUNT);
    expect(new Set(a.map((x) => x.sha256)).size).toBe(AVATAR_COUNT);
    expect(a.map((x) => x.key)).toEqual(Array.from({ length: 32 }, (_, n) => `seed/avatar-${n}.png`));
    for (const x of a) {
      expect(detectImage(x.png)?.ext).toBe('png');
      expect(x.png.length).toBeLessThan(10_000);
      const decoded = PNG.sync.read(x.png);
      expect([decoded.width, decoded.height]).toEqual([96, 128]);
    }
    expect(renderAvatar(7).equals(renderAvatar(7))).toBe(true); // same bytes on every replica and run
  });

  const fakeStore = (preset: Record<string, Buffer> = {}) => {
    const objects = new Map(Object.entries(preset));
    const calls = { puts: 0, gets: 0, failExists: 0 };
    const store = {
      exists: async (_b: string, k: string) => {
        if (calls.failExists-- > 0) throw new Error('boom');
        return objects.has(k);
      },
      get: async (_b: string, k: string) => {
        calls.gets++;
        return objects.get(k)!;
      },
      put: async (_b: string, k: string, d: Buffer) => {
        calls.puts++;
        objects.set(k, d);
      },
    };
    return { store: store as never, objects, calls };
  };

  it('are stored once; the table describes what is really in the bucket', async () => {
    const { store, objects, calls } = fakeStore();
    const table = await ensureAvatars(store);
    expect(table).toHaveLength(32);
    expect(calls.puts).toBe(32);
    expect(objects.size).toBe(32);
    expect(table[5]).toEqual({ key: 'seed/avatar-5.png', sha256: buildAvatars()[5]!.sha256 });
    await ensureAvatars(store); // memoised per store
    expect(calls.puts).toBe(32);
  });

  it('never overwrite an existing object and report the sha of the stored bytes', async () => {
    const foreign = Buffer.from('somebody else\'s avatar');
    const { store, calls } = fakeStore({ 'seed/avatar-3.png': foreign });
    const table = await ensureAvatars(store);
    expect(calls.puts).toBe(31);
    const { createHash } = await import('node:crypto');
    expect(table[3]!.sha256).toBe(createHash('sha256').update(foreign).digest('hex'));
  });

  it('a failed attempt is not remembered: the next call retries', async () => {
    const { store, calls } = fakeStore();
    calls.failExists = 1;
    await expect(ensureAvatars(store)).rejects.toThrow('boom');
    await expect(ensureAvatars(store)).resolves.toHaveLength(32);
  });
});
