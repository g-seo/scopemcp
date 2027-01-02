import { useState, useSyncExternalStore } from 'react';
import { applyTheme, onSystemThemeChange, readTheme, saveTheme, systemTheme } from '../theme.js';

const SUN =
  'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4';
const MOON = 'M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z';

const links = [
  ['/ui/', 'Dashboard'],
  ['/ui/approvals', 'Approvals'],
  ['/ui/sessions', 'Conversation scopes'],
  ['/ui/audit', 'Audit log'],
  ['/ui/onboarding', 'Onboarding'],
] as const;

/** These pages come before sign-in, where the other pages are not reachable yet. */
const signedOutPaths = ['/ui/login', '/ui/setup'];

function currentLink(path: string, href: string) {
  if (path === href) return 'page';
  return href !== '/ui/' && path.startsWith(`${href}/`) ? 'true' : undefined;
}

/** Follows the device until the user picks the other theme, and again once they switch back. */
function ThemeToggle() {
  const [choice, setChoice] = useState(readTheme);
  const system = useSyncExternalStore(onSystemThemeChange, systemTheme, () => 'light' as const);
  const next = (choice === 'system' ? system : choice) === 'dark' ? 'light' : 'dark';
  const label = `Switch to ${next} theme`;

  function toggle() {
    const nextChoice = next === system ? 'system' : next;
    applyTheme(nextChoice);
    saveTheme(nextChoice);
    setChoice(nextChoice);
  }

  return (
    <button className="icon-button" type="button" title={label} aria-label={label} onClick={toggle}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d={next === 'dark' ? MOON : SUN} />
      </svg>
    </button>
  );
}

export function AppHeader({ path }: { path?: string }) {
  return (
    <header className="app-header">
      <div className="app-bar">
        <a className="brand" href="/ui/">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="7" />
            <path d="M12 2v4M12 18v4M2 12h4M18 12h4M12 12h.01" />
          </svg>
          ScopeMCP
        </a>
        <ThemeToggle />
      </div>
      {path !== undefined && !signedOutPaths.includes(path) && (
        <nav className="app-nav" aria-label="Main">
          <ul>
            {links.map(([href, label]) => (
              <li key={href}>
                <a className="nav-link" href={href} aria-current={currentLink(path, href)}>
                  {label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </header>
  );
}
