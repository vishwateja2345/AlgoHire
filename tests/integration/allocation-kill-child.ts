/**
 * Child process for the kill -9 test: runs one allocation job against a database and SIGKILLs itself in the
 * middle of the bulk write (after N insert chunks). No handler runs, nothing is rolled back explicitly: the
 * connection just dies, exactly like `docker kill`.
 *
 *   tsx tests/integration/allocation-kill-child.ts <databaseUrl> <examId> <runId> <killAfterChunks>
 */
import { SystemClock, createPool, setRuntime } from '@ph/kernel';
import { setFaultHook, tuning } from '../../services/allocation/common';
import { runJob } from '../../services/allocation/exec';

const [url, examId, runId, killAfter] = process.argv.slice(2) as [string, string, string, string];
const clock = new SystemClock();
setRuntime({ service: 'allocation', clock });
tuning.writeChunk = Number(process.env.ALLOC_WRITE_CHUNK ?? 50);
const pool = createPool(url, 4);
setFaultHook((point, n) => {
  if (point === 'insert-chunk' && n >= Number(killAfter)) process.kill(process.pid, 'SIGKILL');
});
runJob(pool, { clock }, examId, runId).then(
  () => {
    console.log('finished without being killed');
    process.exit(0);
  },
  (e) => {
    console.error('failed', e);
    process.exit(2);
  },
);
