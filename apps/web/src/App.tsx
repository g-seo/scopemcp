import { DashboardPage } from './pages/DashboardPage.js';
import { LoginPage } from './pages/LoginPage.js';
import { SetupPage } from './pages/SetupPage.js';

export function App() {
  switch (window.location.pathname) {
    case '/ui/setup':
      return <SetupPage />;
    case '/ui/login':
      return <LoginPage />;
    default:
      return <DashboardPage />;
  }
}
