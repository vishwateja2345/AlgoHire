import { signToken } from '@ph/kernel';
import type { Role } from '@ph/contracts';

/** Developer tool: prints a JWT for curl smoke tests.   npx tsx services/lookup/devtools/mint.ts candidate 00000000-0000-4000-8000-000000000001 */
const [role = 'admin', sub = 'dev'] = process.argv.slice(2);
console.log(signToken({ sub, role: role as Role }, process.env.JWT_SECRET ?? 'dev-only-jwt-secret-change-me'));
