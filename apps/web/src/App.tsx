import { AppHeader } from './components/AppHeader.js';
import { ApprovalsPage } from './pages/ApprovalsPage.js';
import { AuditPage } from './pages/AuditPage.js';
import { BindPage } from './pages/BindPage.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { LoginPage } from './pages/LoginPage.js';
import { OnboardingPage } from './pages/OnboardingPage.js';
import { SessionsPage } from './pages/SessionsPage.js';
import { SetupPage } from './pages/SetupPage.js';

export function App() {
  return (
    <>
      <AppHeader />
      {pageFor(window.location.pathname)}
    </>
  );
}

function pageFor(path: string) {
  const detail = /^\/ui\/approvals\/([^/]+)$/.exec(path);
  if (detail) return <ApprovalsPage id={detail[1]} />;
  switch (path) {
    case '/ui/approvals':
      return <ApprovalsPage />;
    case '/ui/sessions':
      return <SessionsPage />;
    case '/ui/onboarding':
      return <OnboardingPage />;
    case '/ui/audit':
      return <AuditPage />;
    case '/ui/bind':
      return <BindPage />;
    case '/ui/setup':
      return <SetupPage />;
    case '/ui/login':
      return <LoginPage />;
    default:
      return <DashboardPage />;
  }
}
