export const THEME_STORAGE_KEY = 'scopemcp.theme';
export type ThemeChoice = 'system' | 'light' | 'dark';

export function readTheme(storage?: Pick<Storage, 'getItem'>): ThemeChoice {
  try {
    const value = (storage ?? window.localStorage).getItem(THEME_STORAGE_KEY);
    if (value === 'light' || value === 'dark') return value;
  } catch {
    // Storage may be unavailable in private browsing or embedded views.
  }
  return 'system';
}

export function applyTheme(choice: ThemeChoice, root = document.documentElement) {
  if (choice === 'system') delete root.dataset.theme;
  else root.dataset.theme = choice;
}

export function saveTheme(choice: ThemeChoice) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    // The choice still applies to the current page.
  }
}

function darkQuery() {
  return typeof window === 'undefined'
    ? undefined
    : window.matchMedia?.('(prefers-color-scheme: dark)');
}

export function systemTheme(): 'light' | 'dark' {
  return darkQuery()?.matches ? 'dark' : 'light';
}

export function onSystemThemeChange(listener: () => void) {
  const query = darkQuery();
  query?.addEventListener('change', listener);
  return () => query?.removeEventListener('change', listener);
}
