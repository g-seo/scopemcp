import { useState } from 'react';

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [message, setMessage] = useState('');

  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(value);
      setMessage('Copied.');
    } catch {
      setMessage('Could not copy. Select the text and copy it manually.');
    }
  }

  return (
    <>
      <button type="button" onClick={copy}>
        {label}
      </button>
      {message && <span role="status">{message}</span>}
    </>
  );
}
