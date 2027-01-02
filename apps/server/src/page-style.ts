// Inline styles keep gateway HTML independent of the web bundle. The design-token test
// checks these values against apps/web/src/styles.css.
export const PAGE_TOKENS_CSS = `:root {
  color-scheme: light dark;
  --color-bg: light-dark(#f6f7f9, #0f1216);
  --color-surface: light-dark(#ffffff, #161a20);
  --color-surface-2: light-dark(#edf0f4, #20262e);
  --color-text: light-dark(#15181d, #e6e9ee);
  --color-text-muted: light-dark(#525a66, #a3acb9);
  --color-border: light-dark(#dfe3e8, #2a3039);
  --color-border-strong: light-dark(#727c89, #838e9d);
  --color-accent: light-dark(#2755c9, #7aa2ff);
  --color-accent-contrast: light-dark(#ffffff, #0b0e13);
  --color-focus: light-dark(#2755c9, #7aa2ff);
  --color-success: light-dark(#1c633c, #9be2b4);
  --color-success-bg: light-dark(#e7f5ed, #193328);
  --color-warning: light-dark(#77470b, #ffcf83);
  --color-warning-bg: light-dark(#fff3de, #392b1a);
  --color-danger: light-dark(#a12e37, #ffabb1);
  --color-danger-bg: light-dark(#fcecef, #3c232b);
  --color-info: light-dark(#244c9d, #a8c5ff);
  --color-info-bg: light-dark(#e9f0ff, #20314e);
  --space-1: 0.25rem;
  --space-2: 0.5rem;
  --space-3: 0.75rem;
  --space-4: 1rem;
  --space-5: 1.5rem;
  --space-6: 2rem;
  --font-sans: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --text-sm: 0.875rem;
  --text-base: 1rem;
  --text-lg: 1.25rem;
  --text-xl: 1.75rem;
  --radius-sm: 0.375rem;
  --radius-md: 0.625rem;
  --radius-lg: 0.875rem;
}`;

export const PAGE_CSS = `${PAGE_TOKENS_CSS}
*, *::before, *::after { box-sizing: border-box; }
body {
  margin: 0;
  padding: clamp(var(--space-4), 5vw, var(--space-6));
  background: var(--color-bg);
  color: var(--color-text);
  font: var(--text-base)/1.6 var(--font-sans);
  overflow-wrap: anywhere;
}
main {
  max-inline-size: 36rem;
  margin-inline: auto;
  padding: clamp(var(--space-4), 4vw, var(--space-6));
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
}
h1 { margin: 0 0 var(--space-3); font-size: var(--text-xl); line-height: 1.25; }
p { margin: 0 0 var(--space-3); }
a { color: var(--color-accent); text-underline-offset: 0.18em; }
button, .button {
  display: inline-block;
  max-inline-size: 100%;
  min-block-size: 2.5rem;
  padding: var(--space-2) var(--space-4);
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-sm);
  background: var(--color-surface);
  color: var(--color-text);
  cursor: pointer;
  font: 600 var(--text-sm)/1.5 var(--font-sans);
  text-decoration: none;
}
button:hover, .button:hover { background: var(--color-surface-2); }
.primary, .primary:hover {
  color: var(--color-accent-contrast);
  background: var(--color-accent);
  border-color: var(--color-accent);
}
form { display: flex; flex-wrap: wrap; gap: var(--space-3); margin-block-start: var(--space-5); }
:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }
code { font-family: var(--font-mono); overflow-wrap: anywhere; }
`;

export function pageHead(title: string) {
  return `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${PAGE_CSS}</style>`;
}
