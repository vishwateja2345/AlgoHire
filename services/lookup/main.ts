import { SERVICE_PORTS } from '@ph/contracts';
import { runService } from '@ph/kernel';
import { consumers } from './handlers';
import { routes } from './routes';

// Every in-flight projection handler holds a connection while the HTTP side needs its own: the kernel default (12) is too tight.
process.env.PG_POOL_MAX ??= '30';

void runService({ name: 'lookup', port: SERVICE_PORTS.lookup, routes, consumers });
