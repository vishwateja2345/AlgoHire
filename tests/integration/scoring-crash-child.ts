/*
 * Child process for the "kill -9 mid-run" tests: starts ONE transaction of the scoring service, writes part of its
 * work and then SIGKILLs itself - no handler, no ROLLBACK, no goodbye - exactly like `docker kill` on a worker.
 * Usage: tsx scoring-crash-child.ts <databaseUrl> chunk <runId> <chunkNo>
 *        tsx scoring-crash-child.ts <databaseUrl> norm  <normRunId>
 */
import { FakeClock, createPool, setRuntime, withTx } from '@ph/kernel';
import { faults } from '../../services/scoring/faults';
import { runNormalisationJob } from '../../services/scoring/normalise';
import { processChunk } from '../../services/scoring/rescore';

const [url, mode, id, chunkNo] = process.argv.slice(2);
const clock = new FakeClock();
setRuntime({ service: 'scoring', clock });
const pool = createPool(url!, 2);
const die = () => {
  process.kill(process.pid, 'SIGKILL');
};

if (mode === 'chunk') {
  faults.midChunk = die;
  void withTx(pool, (tx) => processChunk(tx, { clock }, { runId: id!, chunkNo: Number(chunkNo) })).then(() => {
    console.error('child survived: the fault never fired');
    process.exit(3);
  });
} else {
  faults.midCompute = die;
  void runNormalisationJob(pool, { clock }, id!).then(() => {
    console.error('child survived: the fault never fired');
    process.exit(3);
  });
}
