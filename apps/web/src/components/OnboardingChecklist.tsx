import { useState } from 'react';

// v3 adds the Google Drive item. Completed v2 checklists never acknowledge it, so v2 is not read.
export const ONBOARDING_STORAGE_KEY = 'scopemcp.onboarding.v3';
const storageKey = ONBOARDING_STORAGE_KEY;
const items = [
  'Turn off the built-in Notion connector in Claude and ChatGPT settings. Built-in connectors bypass ScopeMCP scopes.',
  'Turn off the built-in Google Drive connector in Claude and ChatGPT settings. Built-in connectors bypass ScopeMCP scopes.',
  'Turn off unified search in Claude and ChatGPT. Unified search can search every connected service.',
  'Turn off cross-chat memory in Claude and ChatGPT. Content from other conversations can carry over into this conversation.',
  'Use only the ScopeMCP custom connector.',
];

export function OnboardingChecklist() {
  const [checked, setChecked] = useState(() => {
    try {
      return localStorage.getItem(storageKey) ?? '';
    } catch {
      return '';
    }
  });

  function toggle(index: number, value: boolean) {
    const next = items
      .map((_, i) => (i === index ? (value ? '1' : '0') : (checked[i] ?? '0')))
      .join('');
    setChecked(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      // The current page can still keep track of the checklist.
    }
  }

  return (
    <section id="protection-boundary">
      <h2>Protection boundary checklist</h2>
      <ul>
        {items.map((item, index) => (
          <li key={item}>
            <label>
              <input
                type="checkbox"
                checked={checked[index] === '1'}
                onChange={(event) => toggle(index, event.target.checked)}
              />
              {item}
            </label>
          </li>
        ))}
      </ul>
      <p>Content already shown in a conversation or memory cannot be recalled.</p>
    </section>
  );
}
