import { useEffect, useState } from 'react';

const COPIED_MS = 3000;
const messages = {
  copied: 'Copied.',
  failed: 'Could not copy. Select the text and copy it manually.',
};

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [result, setResult] = useState<keyof typeof messages>();

  useEffect(() => {
    // A failure stays visible because the user still has to act on it.
    if (result !== 'copied') return;
    const timer = setTimeout(() => setResult(undefined), COPIED_MS);
    return () => clearTimeout(timer);
  }, [result]);

  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(value);
      setResult('copied');
    } catch {
      setResult('failed');
    }
  }

  return (
    <span className="copy">
      <button type="button" onClick={copy}>
        {label}
      </button>
      {/* The live region stays mounted so screen readers announce the first change. */}
      <span role="status" className={`copy-result ${result ?? ''}`}>
        {result && messages[result]}
      </span>
    </span>
  );
}
