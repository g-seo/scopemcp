import { useEffect, useState } from 'react';
import { api, type NotionAuthorization, type OnboardingStatus } from '../api.js';
import { CopyButton } from './CopyButton.js';
import { OnboardingChecklist } from './OnboardingChecklist.js';

export const ONBOARDING_POLL_MS = 3000;
export const SUGGESTED_PROMPT =
  'Use ScopeMCP to check which pages this conversation can read, and help me set up a scope if none is set.';

const steps = [
  ['signIn', 'Sign in with Notion'],
  ['connectClient', 'Connect a client'],
  ['tryIt', 'Try it'],
] as const;
const clients = ['claude.ai', 'ChatGPT', 'Local clients'] as const;

type ChecklistMode = 'inline' | 'link';

function ClientInstructions({
  status,
  checklist,
}: {
  status: OnboardingStatus;
  checklist: ChecklistMode;
}) {
  const [client, setClient] = useState<(typeof clients)[number]>('claude.ai');
  const local = client === 'Local clients';
  const url = local ? status.profileUrl : status.mcpUrl;

  return (
    <>
      {/* biome-ignore lint/a11y/useSemanticElements: This group switches instructions outside a form. */}
      <div className="segmented client-tabs" role="group" aria-label="Client">
        {clients.map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={client === name}
            onClick={() => setClient(name)}
          >
            {name}
          </button>
        ))}
      </div>
      {client === 'claude.ai' && (
        <p>
          In claude.ai, open Settings &gt; Connectors &gt; Add custom connector, name it ScopeMCP,
          and enter this URL.
        </p>
      )}
      {client === 'ChatGPT' && (
        <p>
          In ChatGPT, open Settings &gt; Apps &gt; Advanced settings, turn on Developer mode, and
          select Create. Choose OAuth for authentication and enter this URL.
        </p>
      )}
      {local && (
        <>
          <p>
            Local clients do not send conversation information. Create a Profile URL on the
            Conversation scopes page and add it to your client as a remote MCP server.
          </p>
          <p>
            <a href="/ui/sessions">Open Conversation scopes</a>
          </p>
        </>
      )}
      {url && (
        <div className="copy-row">
          <code>{url}</code>
          <CopyButton value={url} label={local ? 'Copy Profile URL' : 'Copy MCP URL'} />
        </div>
      )}
      <p
        className={status.steps.connectClient ? 'progress done' : 'progress waiting'}
        aria-live="polite"
      >
        {status.steps.connectClient
          ? 'A client is connected.'
          : 'Waiting for your client. This step completes when ScopeMCP receives its first tools list request.'}
      </p>
      {checklist === 'link' ? (
        <a href="#protection-boundary">Review the protection boundary checklist</a>
      ) : (
        <details>
          <summary>Review the protection boundary checklist</summary>
          <OnboardingChecklist />
        </details>
      )}
    </>
  );
}

export function Onboarding({
  csrfToken,
  pollMs = ONBOARDING_POLL_MS,
  checklist,
  collapsible,
}: {
  csrfToken: string;
  pollMs?: number;
  checklist: ChecklistMode;
  collapsible?: boolean;
}) {
  const [status, setStatus] = useState<OnboardingStatus>();
  const [selectedStep, setSelectedStep] = useState<number>();
  const [expired, setExpired] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [connectError, setConnectError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setTimeout>;

    async function poll() {
      try {
        const response = await api<OnboardingStatus>('/api/onboarding');
        if (!mounted) return;
        if (response.status === 401) {
          setExpired(true);
          setUnavailable(false);
          return;
        }
        if (response.status !== 200) throw new Error('Onboarding unavailable');
        setStatus(response.data);
        setUnavailable(false);
        if (steps.every(([key]) => response.data.steps[key])) return;
      } catch {
        if (!mounted) return;
        setUnavailable(true);
      }
      timer = setTimeout(poll, pollMs);
    }

    void poll();
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  }, [pollMs]);

  async function connectNotion() {
    setBusy(true);
    setConnectError('');
    try {
      const { status, data } = await api<NotionAuthorization>('/api/adapters/notion/connect', {
        method: 'POST',
        csrfToken,
      });
      if (status !== 200) throw new Error('Notion connection unavailable');
      window.location.assign(data.authorizationUrl);
    } catch {
      setConnectError('Could not connect Notion. Try again.');
      setBusy(false);
    }
  }

  const current = status ? steps.findIndex(([key]) => !status.steps[key]) : 0;
  const complete = current === -1;
  const selected = selectedStep ?? (current < 0 ? steps.length - 1 : current);
  const content = status && !expired && (
    <>
      <ol className="stepper">
        {steps.map(([key, label], index) => (
          <li className={status.steps[key] ? 'step done' : 'step'} key={key}>
            <button
              type="button"
              aria-pressed={selected === index}
              aria-controls="onboarding-panel"
              aria-current={current === index ? 'step' : undefined}
              onClick={() => setSelectedStep(index)}
            >
              {label}
            </button>
            <span
              className={`badge ${status.steps[key] ? 'success' : current === index ? 'info' : ''}`}
              aria-live="polite"
            >
              {status.steps[key] ? 'Done' : current === index ? 'Current' : 'Not started'}
            </span>
          </li>
        ))}
      </ol>
      <div className="panel" id="onboarding-panel">
        {selected === 0 && (
          <>
            <p>Signing in with Notion also connects Notion.</p>
            {status.steps.signIn ? (
              <p className="progress done">Notion is connected.</p>
            ) : (
              <button className="primary" type="button" onClick={connectNotion} disabled={busy}>
                Connect Notion
              </button>
            )}
            {connectError && <p role="alert">{connectError}</p>}
          </>
        )}
        {selected === 1 && <ClientInstructions status={status} checklist={checklist} />}
        {selected === 2 && (
          <>
            <p>Send this prompt in a new conversation with your client.</p>
            <pre>
              <code>{SUGGESTED_PROMPT}</code>
            </pre>
            <CopyButton value={SUGGESTED_PROMPT} label="Copy prompt" />
            <p
              className={status.steps.tryIt ? 'progress done' : 'progress waiting'}
              aria-live="polite"
            >
              {status.steps.tryIt
                ? 'ScopeMCP received the first tool call. You are all set.'
                : 'This step completes when ScopeMCP receives the first tool call from your client.'}
            </p>
          </>
        )}
      </div>
    </>
  );

  const next = encodeURIComponent(window.location.pathname + window.location.search);
  return (
    // biome-ignore lint/a11y/useSemanticElements: Preserve the dashboard section structure.
    <div className="onboarding" role="region" aria-labelledby="onboarding-heading">
      <h2 id="onboarding-heading">Get started</h2>
      {expired && (
        <p>
          Session expired. <a href={`/ui/login?next=${next}`}>Sign in again</a>
        </p>
      )}
      {unavailable && <p role="alert">Cannot check onboarding progress. Retrying.</p>}
      {!status && !expired && !unavailable && (
        <p className="loading">Checking onboarding progress.</p>
      )}
      {collapsible && content ? (
        <details open={!complete || selectedStep !== undefined}>
          <summary hidden={!complete}>Setup complete: review the onboarding steps</summary>
          {content}
        </details>
      ) : (
        content
      )}
    </div>
  );
}
