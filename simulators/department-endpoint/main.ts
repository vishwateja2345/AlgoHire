import { SIM_PORTS } from '@ph/contracts';
import { runService } from '@ph/kernel';
import { simRoutes } from './routes';
import { DepartmentSim } from './sim';

/**
 * Department endpoint simulator (port 8205): no database, no broker. State is in memory; the per-exam clock comes from
 * Redis (RedisClock inside runService) so signature timestamps are judged on the same clock the platform signs with.
 */
void runService({
  name: 'department-endpoint',
  port: SIM_PORTS['department-endpoint'],
  database: false,
  messaging: false,
  routes: (ctx) => simRoutes(new DepartmentSim(ctx.clock)),
});
