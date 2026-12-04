import jwt from 'jsonwebtoken';
import type { Principal, Role } from '@ph/contracts';
import { ROLES } from '@ph/contracts';
import { unauthorized } from './errors';

export function signToken(p: Principal, secret: string, ttlSec = 12 * 3600): string {
  return jwt.sign({ role: p.role, name: p.name, deptId: p.deptId, hubId: p.hubId, centreId: p.centreId }, secret, {
    subject: p.sub,
    expiresIn: ttlSec,
    algorithm: 'HS256',
  });
}

export function verifyToken(token: string, secret: string): Principal {
  const d = jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
  const role = d.role as Role;
  if (!d.sub || !ROLES.includes(role)) throw unauthorized('invalid token');
  return { sub: d.sub, role, name: d.name, deptId: d.deptId, hubId: d.hubId, centreId: d.centreId };
}

export function principalFromHeader(header: string | undefined, secret: string): Principal | null {
  if (!header?.startsWith('Bearer ')) return null;
  try {
    return verifyToken(header.slice(7), secret);
  } catch {
    return null;
  }
}
