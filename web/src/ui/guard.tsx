import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { ROLE_LABEL, homeFor } from '../lib/reference';
import { useSession } from '../lib/session';
import { Btn, LinkBtn } from './comp';
import { Icon } from './Icon';

/** Gate a branch of the router by role (`admin` always passes, as on the server). */
export function RequireRole({ roles, children, desk }: { roles: string[]; children: ReactNode; desk?: string }) {
  const { session, logout } = useSession();
  const loc = useLocation();
  const staffArea = loc.pathname.startsWith('/console') || loc.pathname.startsWith('/dept');
  if (!session) return <Navigate to={`/login?${staffArea ? 'as=staff&' : ''}next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  if (session.role === 'admin' || roles.includes(session.role)) return <>{children}</>;
  return (
    <div className="wrap" style={{ padding: '48px 0 80px', maxWidth: 640 }}>
      <div className="card accent bad">
        <div className="card-body stack">
          <div className="row">
            <Icon name="lock" size={28} />
            <div>
              <h2 style={{ margin: 0 }}>{desk ?? 'This page is for another role'}</h2>
              <p className="muted" style={{ margin: 0 }}>
                You are signed in as {ROLE_LABEL[session.role] ?? session.role}. This page is for {roles.map((r) => ROLE_LABEL[r] ?? r).join(' or ')}.
              </p>
            </div>
          </div>
          <div className="row">
            <LinkBtn to={homeFor(session.role)}>Go to my page</LinkBtn>
            <Btn variant="outline" onClick={logout}>
              Sign in as someone else
            </Btn>
          </div>
        </div>
      </div>
    </div>
  );
}
