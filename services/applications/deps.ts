import type { Clock, KernelConfig, Logger, ObjectStore, Pool } from '@ph/kernel';

/** What the domain functions need from the service context (ServiceContext satisfies it; tests pass lighter fakes). */
export interface Deps {
  pool: Pool;
  clock: Clock;
  store: ObjectStore;
  log: Logger;
  cfg: Pick<KernelConfig, 'demoMode'>;
}
