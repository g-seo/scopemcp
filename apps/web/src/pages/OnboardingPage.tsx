import { useEffect, useState } from 'react';
import { loadSession, type Session } from '../api.js';
import { Onboarding } from '../components/Onboarding.js';

export function OnboardingPage({ pollMs }: { pollMs?: number }) {
  const [session, setSession] = useState<Session | null>();
  const [error, setError] = useState('');

  useEffect(() => {
    let mounted = true;
    loadSession()
      .then((result) => {
        if (mounted) setSession(result);
      })
      .catch(() => {
        if (mounted) setError('Cannot load the session.');
      });
    return () => {
      mounted = false;
    };
  }, []);

  return (
    <main>
      <h1>Onboarding</h1>
      {error && <p role="alert">{error}</p>}
      {session === undefined && !error && (
        <p role="status" className="loading">
          Loading
        </p>
      )}
      {session && <Onboarding csrfToken={session.csrfToken} pollMs={pollMs} checklist="inline" />}
    </main>
  );
}
