import { DISTRICTS } from '@ph/contracts';
import { envBool } from '@ph/kernel';
import { HttpError, Stack, until } from './lib/http';

const EXAM_ID = 'ssrb-demo';
const DAY_MS = 86_400_000;

async function main(): Promise<void> {
  if (!envBool('DEMO_MODE', true)) return;

  const count = Number(process.env.SEED_CANDIDATES ?? 1500);
  if (!Number.isSafeInteger(count) || count < 1 || count > 900_000) {
    throw new Error('SEED_CANDIDATES must be an integer between 1 and 900000');
  }

  const base = (process.env.BASE_URL ?? 'http://localhost:8080').replace(/\/$/, '');
  const stack = new Stack(base);
  await until('demo administrator can log in', async () => {
    await stack.connect();
    return true;
  });

  const examPath = `/api/v1/exams/${EXAM_ID}`;
  const exam = await stack.anon.get(examPath, { ok: [404] });
  if (exam.status === 404) {
    const now = Date.parse((await stack.clock.get(EXAM_ID)).now);
    await stack.admin.post('/api/v1/exams', {
      id: EXAM_ID,
      name: 'Saptagiri Combined Recruitment Examination (Demo)',
      shortName: 'SSRB Demo',
      examDate: new Date(now + 60 * DAY_MS).toISOString().slice(0, 10),
      applicationOpensAt: new Date(now - DAY_MS).toISOString(),
      applicationClosesAt: new Date(now + 30 * DAY_MS).toISOString(),
    }).catch((error: unknown) => {
      if (!(error instanceof HttpError) || error.code !== 'EXAM_EXISTS') throw error;
    });
  }

  for (let startIndex = 0; startIndex < count; startIndex += 10_000) {
    await stack.admin.post(`${examPath}/applications/seed`, {
      count: Math.min(10_000, count - startIndex),
      seed: EXAM_ID,
      startIndex,
      districts: DISTRICTS.map(({ code }) => code),
    });
  }

  await until('allocation receives the demo exam', async () => {
    const { body } = await stack.admin.get(`${examPath}/allocation/summary`, { query: { centres: 'false' } });
    return Boolean(body.shifts?.length);
  });

  console.log(`Demo exam ${EXAM_ID} is available with ${count} synthetic applications. Use the candidate login to apply or the admin login to review the dataset.`);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
