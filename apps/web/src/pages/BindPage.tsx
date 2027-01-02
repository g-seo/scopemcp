import { useEffect, useState } from 'react';
import {
  type AdapterStatus,
  type AllowedSummary,
  api,
  isAdapterAvailable,
  saveErrorMessage,
} from '../api.js';
import { AllowedItems } from '../components/AllowedItems.js';
import {
  type ScopeNode,
  ScopePicker,
  type ScopeRuleInput,
  type ScopeTree,
} from '../components/ScopePicker.js';

const NEW_LINK = 'This link cannot be used. Request a new setup link in Claude or ChatGPT.';

type BindInfo = { adapters: AdapterStatus[]; existingRules: ScopeRuleInput[] };
type Loaded = BindInfo & { ticket: string; csrfToken: string };

export function BindPage() {
  const ticket = new URLSearchParams(window.location.search).get('ticket') ?? '';
  const [loaded, setLoaded] = useState<Loaded>();
  const [state, setState] = useState<'loading' | 'ready' | 'invalid' | 'saved'>('loading');
  const [allowed, setAllowed] = useState<AllowedSummary>();
  const [error, setError] = useState('');

  useEffect(() => {
    // A response for an earlier ticket never replaces the current one.
    let current = true;
    setLoaded(undefined);
    setState('loading');
    setAllowed(undefined);
    setError('');
    async function load() {
      const session = await api<{ csrfToken: string }>('/api/session');
      if (!current) return;
      if (session.status === 401) {
        const next = window.location.pathname + window.location.search;
        window.location.replace(`/ui/login?next=${encodeURIComponent(next)}`);
        return;
      }
      if (session.status !== 200) throw new Error();
      const bind = await api<BindInfo>(`/api/bind?ticket=${encodeURIComponent(ticket)}`);
      if (!current) return;
      if (bind.status === 404 || bind.status === 410) {
        setState('invalid');
        return;
      }
      if (bind.status !== 200) throw new Error();
      setLoaded({
        ticket,
        csrfToken: session.data.csrfToken,
        adapters: bind.data.adapters,
        existingRules: bind.data.existingRules ?? [],
      });
      setState('ready');
    }
    load().catch(() => {
      if (current) setError('Cannot load setup information. Refresh the page.');
    });
    return () => {
      current = false;
    };
  }, [ticket]);

  async function browse(adapterId: string, url: string) {
    if (!loaded) return null;
    setError('');
    try {
      const response = await api<ScopeTree & { error?: string }>('/api/bind/browse', {
        method: 'POST',
        body: { ticket: loaded.ticket, adapterId, url },
        csrfToken: loaded.csrfToken,
      });
      if (response.status === 410 || response.data.error === 'invalid_ticket') {
        setState('invalid');
      } else if (response.status === 200) {
        return response.data;
      } else {
        setError(
          adapterId === 'gdrive'
            ? 'Cannot load Google Drive items. Check the URL and your access.'
            : 'Cannot load Notion pages. Check the URL and your access.',
        );
      }
    } catch {
      setError('Cannot reach the server.');
    }
    return null;
  }

  async function search(adapterId: string, query: string) {
    if (!loaded) return null;
    setError('');
    try {
      const { status, data } = await api<{ results: ScopeNode[]; error?: string }>(
        '/api/bind/search',
        {
          method: 'POST',
          body: { ticket: loaded.ticket, adapterId, query },
          csrfToken: loaded.csrfToken,
        },
      );
      if (status === 410 || data.error === 'invalid_ticket') setState('invalid');
      else if (status === 200) return data.results;
      else setError('Cannot search this service. Check your access and try again.');
    } catch {
      setError('Cannot reach the server.');
    }
    return null;
  }

  async function save(rules: ScopeRuleInput[]) {
    if (!loaded) return;
    setError('');
    try {
      const { status, data } = await api<{ error?: string; allowed?: AllowedSummary }>(
        '/api/bind',
        {
          method: 'POST',
          body: { ticket: loaded.ticket, rules },
          csrfToken: loaded.csrfToken,
        },
      );
      if (status === 200) {
        setAllowed(data.allowed);
        setState('saved');
      } else if (status === 404 || status === 410) setState('invalid');
      else setError(saveErrorMessage(data.error));
    } catch {
      setError('Cannot reach the server.');
    }
  }

  const anyAvailable = loaded?.adapters.some(isAdapterAvailable) ?? false;
  return (
    <main className="page-card">
      <h1>Scope for this conversation</h1>
      {state !== 'saved' && state !== 'invalid' && (
        <p>Select Notion and Google Drive scopes together and save them at once.</p>
      )}
      {error && <p role="alert">{error}</p>}
      {state === 'loading' && !error && (
        <p role="status" className="loading">
          Checking
        </p>
      )}
      {state === 'invalid' && <p role="alert">{NEW_LINK}</p>}
      {state === 'saved' && (
        <>
          <p role="status" className="success">
            Scope saved. Return to your Claude or ChatGPT conversation.
          </p>
          {allowed && <AllowedItems allowed={allowed} adapters={loaded?.adapters} />}
        </>
      )}
      {state === 'ready' && loaded && (
        <>
          {!anyAvailable && (
            <p>
              <a href="/ui/">Connect Notion or Google Drive in the dashboard first.</a>
            </p>
          )}
          <ScopePicker
            key={loaded.ticket}
            adapters={loaded.adapters}
            initialRules={loaded.existingRules}
            browse={browse}
            search={search}
            onSave={save}
            saveLabel="Save scope"
          />
        </>
      )}
    </main>
  );
}
