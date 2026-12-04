import { SERVICE_PORTS } from '@ph/contracts';
import { runService } from '@ph/kernel';
import { consumers } from './handlers';
import { routes } from './routes';

void runService({ name: 'ledger', port: SERVICE_PORTS.ledger, consumers, routes });
