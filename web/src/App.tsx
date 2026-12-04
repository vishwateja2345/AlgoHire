import { Suspense, lazy, useEffect } from 'react';
import type { ComponentType } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { ExamProvider } from './lib/exam';
import { MOCK } from './lib/mockflag';
import { SessionProvider } from './lib/session';
import { ToastProvider } from './lib/toast';
import { Skeleton } from './ui/comp';
import { ConfirmProvider } from './ui/dialog';
import { RequireRole } from './ui/guard';
import { PrefsProvider } from './ui/prefs';
import { ConsoleShell, PortalShell, PublicShell } from './ui/shell';

/* Pages are discovered, not imported by name, so a page that has not been written yet shows a placeholder instead of breaking the build. */
const modules = import.meta.glob<{ default: ComponentType }>('./pages/**/*.tsx');
function Missing({ name }: { name: string }) {
  return (
    <div className="wrap" style={{ padding: '60px 0' }}>
      <div className="alert warn">
        <div>
          <b>{name}</b> is not built yet.
        </div>
      </div>
    </div>
  );
}
const page = (name: string) =>
  lazy(async () => {
    const load = modules[`./pages/${name}.tsx`];
    return load ? await load() : { default: () => <Missing name={name} /> };
  });

const MockPanel = lazy(() => import('./ui/mockpanel'));
const Home = page('public/Home');
const Notices = page('public/Notices');
const About = page('public/About');
const Help = page('public/Help');
const Login = page('public/Login');
const Register = page('public/Register');
const VerifyEntry = page('public/VerifyEntry');
const Verify = page('public/Verify');
const NotFound = page('public/NotFound');
const Results = page('results/Results');
const Checkout = page('portal/Checkout');
const PortalHome = page('portal/Home');
const Application = page('portal/Application');
const Fee = page('portal/Fee');
const AdmitCard = page('portal/AdmitCard');
const AnswerKey = page('portal/AnswerKey');
const PortalResult = page('portal/Result');
const Inbox = page('portal/Inbox');
const Dept = page('dept/Dept');
const ControlRoom = page('console/ControlRoom');
const Allocation = page('console/Allocation');
const CardsDesk = page('console/CardsDesk');
const Finance = page('console/Finance');
const Scanning = page('console/Scanning');
const Keys = page('console/Keys');
const ResultsDesk = page('console/ResultsDesk');
const Helpdesk = page('console/Helpdesk');
const Campaigns = page('console/Campaigns');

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

export function App() {
  return (
    <BrowserRouter>
      <PrefsProvider>
        <SessionProvider>
          <ExamProvider>
            <ToastProvider>
              <ConfirmProvider>
                <ScrollTop />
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
                      <Route path="keys" element={<RequireRole roles={['key_expert']} desk="Answer keys desk"><Keys /></RequireRole>} />
                      <Route path="results" element={<RequireRole roles={['results_officer']} desk="Results desk"><ResultsDesk /></RequireRole>} />
                      <Route path="helpdesk" element={<RequireRole roles={['helpdesk']} desk="Helpdesk"><Helpdesk /></RequireRole>} />
                      <Route path="notifications" element={<RequireRole roles={['results_officer', 'helpdesk', 'controller', 'finance']} desk="Notifications desk"><Campaigns /></RequireRole>} />
                      <Route path="*" element={<Navigate to="/console" replace />} />
                    </Route>
                  </Routes>
                </Suspense>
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
