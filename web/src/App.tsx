import { Suspense, lazy, useEffect } from 'react';
import type { ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { ExamProvider } from './lib/exam';
import { MOCK } from './lib/mockflag';
import { SessionProvider } from './lib/session';
import { ToastProvider } from './lib/toast';
import { AppErrorBoundary } from './pages/public/unavailable';
import { Skeleton } from './ui/comp';
import { ConfirmProvider } from './ui/dialog';
import { RequireRole } from './ui/guard';
import { PrefsProvider } from './ui/prefs';
import { ConsoleShell, PortalShell, PublicShell } from './ui/shell';

const MockPanel = lazy(() => import('./ui/mockpanel'));
const Home = lazy(() => import('./pages/public/Home'));
const Notices = lazy(() => import('./pages/public/Notices'));
const About = lazy(() => import('./pages/public/About'));
const Help = lazy(() => import('./pages/public/Help'));
const Login = lazy(() => import('./pages/public/Login'));
const Register = lazy(() => import('./pages/public/Register'));
const VerifyEntry = lazy(() => import('./pages/public/VerifyEntry'));
const Verify = lazy(() => import('./pages/public/Verify'));
const NotFound = lazy(() => import('./pages/public/NotFound'));
const Results = lazy(() => import('./pages/results/Results'));
const Checkout = lazy(() => import('./pages/portal/Checkout'));
const PortalHome = lazy(() => import('./pages/portal/Home'));
const Application = lazy(() => import('./pages/portal/Application'));
const Fee = lazy(() => import('./pages/portal/Fee'));
const AdmitCard = lazy(() => import('./pages/portal/AdmitCard'));
const AnswerKey = lazy(() => import('./pages/portal/AnswerKey'));
const PortalResult = lazy(() => import('./pages/portal/Result'));
const Inbox = lazy(() => import('./pages/portal/Inbox'));
const Dept = lazy(() => import('./pages/dept/Dept'));
const ControlRoom = lazy(() => import('./pages/console/ControlRoom'));
const Allocation = lazy(() => import('./pages/console/Allocation'));
const CardsDesk = lazy(() => import('./pages/console/CardsDesk'));
const Finance = lazy(() => import('./pages/console/Finance'));
const Scanning = lazy(() => import('./pages/console/Scanning'));
const Checkin = lazy(() => import('./pages/console/checkin/Checkin'));
const Keys = lazy(() => import('./pages/console/Keys'));
const ResultsDesk = lazy(() => import('./pages/console/ResultsDesk'));
const Helpdesk = lazy(() => import('./pages/console/Helpdesk'));
const Campaigns = lazy(() => import('./pages/console/Campaigns'));

const OPS = ['admin', 'controller', 'finance', 'scanning_ops', 'results_officer', 'key_expert', 'helpdesk'];

function ScrollTop() {
  const { pathname, hash } = useLocation();
  useEffect(() => {
    if (hash) {
      // let the page render its anchors first
      const id = window.setTimeout(() => document.getElementById(hash.slice(1))?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
      return () => window.clearTimeout(id);
    }
    window.scrollTo(0, 0);
  }, [pathname, hash]);
  return null;
}

const Wait = () => (
  <div className="wrap" style={{ paddingTop: 32, maxWidth: 760 }}>
    <Skeleton lines={5} h={20} />
  </div>
);

/** A page that fails to draw shows the "service unavailable" page instead of a white screen; going to another page clears it. */
function Guarded({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return <AppErrorBoundary resetKey={pathname}>{children}</AppErrorBoundary>;
}

export function App() {
  return (
    <BrowserRouter>
      <PrefsProvider>
        <SessionProvider>
          <ExamProvider>
            <ToastProvider>
              <ConfirmProvider>
                <ScrollTop />
                <Guarded>
                <Suspense fallback={<Wait />}>
                  <Routes>
                    <Route path="checkout/:orderId" element={<Checkout />} />
                    <Route element={<PublicShell />}>
                      <Route index element={<Home />} />
                      <Route path="notices" element={<Notices />} />
                      <Route path="about" element={<About />} />
                      <Route path="help" element={<Help />} />
                      <Route path="login" element={<Login />} />
                      <Route path="register" element={<Register />} />
                      <Route path="results" element={<Results />} />
                      <Route path="verify" element={<VerifyEntry />} />
                      <Route path="v/:token" element={<Verify />} />
                      <Route
                        path="portal"
                        element={
                          <RequireRole roles={['candidate']} desk="Candidate portal">
                            <PortalShell />
                          </RequireRole>
                        }
                      >
                        <Route index element={<PortalHome />} />
                        <Route path="application" element={<Application />} />
                        <Route path="fee" element={<Fee />} />
                        <Route path="admit-card" element={<AdmitCard />} />
                        <Route path="answer-key" element={<AnswerKey />} />
                        <Route path="result" element={<PortalResult />} />
                        <Route path="notifications" element={<Inbox />} />
                        <Route path="card" element={<Navigate to="/portal/admit-card" replace />} />
                        <Route path="hall-ticket" element={<Navigate to="/portal/admit-card" replace />} />
                        <Route path="objections" element={<Navigate to="/portal/answer-key" replace />} />
                      </Route>
                      <Route
                        path="dept"
                        element={
                          <RequireRole roles={['department']} desk="Department portal">
                            <Dept />
                          </RequireRole>
                        }
                      />
                      <Route path="*" element={<NotFound />} />
                    </Route>
                    <Route path="console" element={<ConsoleShell />}>
                      <Route index element={<RequireRole roles={OPS} desk="Control room"><ControlRoom /></RequireRole>} />
                      <Route path="allocation" element={<RequireRole roles={['controller']} desk="Allocation desk"><Allocation /></RequireRole>} />
                      <Route path="cards" element={<RequireRole roles={['controller', 'helpdesk']} desk="Admit card desk"><CardsDesk /></RequireRole>} />
                      <Route path="finance" element={<RequireRole roles={['finance']} desk="Finance desk"><Finance /></RequireRole>} />
                      <Route path="scanning" element={<RequireRole roles={['scanning_ops', 'reviewer']} desk="Scanning desk"><Scanning /></RequireRole>} />
                      <Route path="checkin" element={<RequireRole roles={['centre', 'scanning_ops']} desk="Exam-day check-in"><Checkin /></RequireRole>} />
                      <Route path="keys" element={<RequireRole roles={['key_expert']} desk="Answer keys desk"><Keys /></RequireRole>} />
                      <Route path="results" element={<RequireRole roles={['results_officer']} desk="Results desk"><ResultsDesk /></RequireRole>} />
                      <Route path="helpdesk" element={<RequireRole roles={['helpdesk']} desk="Helpdesk"><Helpdesk /></RequireRole>} />
                      <Route path="notifications" element={<RequireRole roles={['results_officer', 'helpdesk']} desk="Notifications desk"><Campaigns /></RequireRole>} />
                      <Route path="*" element={<Navigate to="/console" replace />} />
                    </Route>
                  </Routes>
                </Suspense>
                </Guarded>
                {MOCK ? (
                  <Suspense fallback={null}>
                    <MockPanel />
                  </Suspense>
                ) : null}
              </ConfirmProvider>
            </ToastProvider>
          </ExamProvider>
        </SessionProvider>
      </PrefsProvider>
    </BrowserRouter>
  );
}
