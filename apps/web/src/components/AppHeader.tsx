import { useState } from 'react';
import { applyTheme, readTheme, saveTheme, type ThemeChoice } from '../theme.js';

const themes = [
  ['system', 'System'],
  ['light', 'Light'],
  ['dark', 'Dark'],
] as const;

export function AppHeader() {
  const [theme, setTheme] = useState(readTheme);

  function choose(choice: ThemeChoice) {
    applyTheme(choice);
    saveTheme(choice);
    setTheme(choice);
  }

  return (
    <header className="app-header">
      <a className="brand" href="/ui/">
        ScopeMCP
      </a>
      {/* biome-ignore lint/a11y/useSemanticElements: The header groups theme buttons outside a form. */}
      <div role="group" aria-label="Theme" className="theme-toggle">
        {themes.map(([choice, label]) => (
          <button
            key={choice}
            type="button"
            aria-pressed={theme === choice}
            onClick={() => choose(choice)}
          >
            {label}
          </button>
        ))}
      </div>
    </header>
  );
}
