import { useState } from 'react';

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [message, setMessage] = useState('');

  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(value);
      setMessage('복사했습니다.');
    } catch {
      setMessage('복사하지 못했습니다. 직접 선택해 복사하세요.');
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
