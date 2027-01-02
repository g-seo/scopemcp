import { useEffect } from 'react';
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
  const path = window.location.pathname;
  const { title, page } = pageFor(path);

  useEffect(() => {
    document.title = `${title} · ScopeMCP`;
  }, [title]);

  return (
    <>
      <a className="skip-link" href="#content">
        Skip to main content
      </a>
      <AppHeader path={path} />
      <div id="content" tabIndex={-1}>
        {page}
      </div>
    </>
  );
}

function pageFor(path: string) {
  const detail = /^\/ui\/approvals\/([^/]+)$/.exec(path);
  if (detail) return { title: 'Scope expansion request', page: <ApprovalsPage id={detail[1]} /> };
  switch (path) {
    case '/ui/approvals':
      return { title: 'Approval requests', page: <ApprovalsPage /> };
    case '/ui/sessions':
      return { title: 'Conversation scopes', page: <SessionsPage /> };
    case '/ui/onboarding':
      return { title: 'Onboarding', page: <OnboardingPage /> };
    case '/ui/audit':
      return { title: 'Audit log', page: <AuditPage /> };
    case '/ui/bind':
      return { title: 'Scope for this conversation', page: <BindPage /> };
    case '/ui/setup':
      return { title: 'Set up', page: <SetupPage /> };
    case '/ui/login':
      return { title: 'Sign in', page: <LoginPage /> };
    default:
      return { title: 'Dashboard', page: <DashboardPage /> };
  }
}
