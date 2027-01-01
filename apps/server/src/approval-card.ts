import type { UiResource } from './mcp-extensions.js';
import { pageHead } from './page-style.js';

export const APPROVAL_CARD_URI = 'ui://scopemcp/approval-card.html';

export const APPROVAL_CARD_SCRIPT = `
function startApprovalCard(win, { pollMs }) {
  const card = win.document.getElementById('card');
  const parent = win.parent;
  const replies = new Map();
  let nextId = 0;
  let generation = 0;
  let terminal = false;
  let timer;

  function send(method, params, reply) {
    const message = { jsonrpc: '2.0', method, params };
    if (reply) {
      message.id = ++nextId;
      replies.set(message.id, reply);
    }
    parent.postMessage(message, '*');
  }

  function show(text, allowed) {
    card.textContent = text;
    if (!allowed) return;
    const count = win.document.createElement('p');
    count.textContent = 'Allowed ' + allowed.count + (allowed.count === 1 ? ' item' : ' items');
    const list = win.document.createElement('ul');
    for (const item of allowed.items) {
      const entry = win.document.createElement('li');
      const service = item.adapterId === 'notion' ? 'Notion' :
        item.adapterId === 'gdrive' ? 'Google Drive' : item.adapterId;
      entry.textContent = item.label + ' (' + service + ')';
      list.appendChild(entry);
    }
    card.appendChild(count);
    card.appendChild(list);
  }

  function showTerminal(status, allowed) {
    switch (status?.toLowerCase()) {
      case 'saved':
      case 'approved':
        show('Scope approved.', allowed);
        return true;
      case 'denied':
        show('The request was denied.');
        return true;
      case 'expired':
        show('This link is no longer available. Ask for a new link.');
        return true;
      default:
        return false;
    }
  }

  function render(result) {
    if (terminal) return;
    win.clearTimeout(timer);
    const current = ++generation;
    const data = result.structuredContent ?? {};
    terminal = showTerminal(data.status, data.allowed);
    if (terminal) return;
    const url = data.setupUrl ?? data.approvalUrl;
    const ticket = result._meta?.['scopemcp/approvalCard']?.statusTicket;
    if (!url || !ticket) {
      show('No approval is pending.');
      return;
    }
    show('Waiting for approval in ScopeMCP.');
    const button = win.document.createElement('button');
    button.textContent = 'Open ScopeMCP';
    button.addEventListener('click', () => send('ui/open-link', { url }, () => {}));
    card.appendChild(button);

    function schedule() {
      timer = win.setTimeout(() => {
        send('tools/call', { name: 'scope_setup_status', arguments: { ticket } }, (response) => {
          if (generation !== current) return;
          const status = response.result?.structuredContent;
          terminal = showTerminal(status?.status, status?.allowed);
          if (!terminal) {
            schedule();
            return;
          }
          if (status.status === 'approved') {
            send('ui/message', {
              role: 'user',
              content: [{ type: 'text', text: 'I finished the ScopeMCP approval. Please continue.' }],
            }, () => {});
          }
        });
      }, pollMs);
    }
    schedule();
  }

  win.addEventListener('message', (event) => {
    if (event.source !== parent || event.data?.jsonrpc !== '2.0') return;
    const message = event.data;
    if (message.method === 'ui/notifications/tool-result') {
      render(message.params);
      return;
    }
    if (message.method || !replies.has(message.id)) return;
    const reply = replies.get(message.id);
    replies.delete(message.id);
    reply(message);
  });

  send('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'ScopeMCP approval card', version: '0.0.0' },
    appCapabilities: {},
  }, (response) => {
    if (!response.error) send('ui/notifications/initialized', {});
  });
}
`;

export function approvalCardHtml(pollMs = 3000) {
  return `<!doctype html>
<html lang="en">
<head>${pageHead('ScopeMCP approval')}<style>
body { padding: var(--space-2); }
#card { font-weight: 600; }
#card button { display: block; margin-block-start: var(--space-3); }
#card p, #card ul { margin-block: var(--space-2) 0; font-weight: 400; }
</style></head>
<body><main id="card" aria-live="polite"></main>
<script type="module">${APPROVAL_CARD_SCRIPT}
startApprovalCard(window, { pollMs: ${pollMs} });</script>
</body></html>`;
}

export const APPROVAL_CARD_RESOURCE: UiResource = {
  uri: APPROVAL_CARD_URI,
  name: 'scopemcp-approval-card',
  title: 'ScopeMCP approval',
  description: 'Open ScopeMCP to choose access and check the result here.',
  html: approvalCardHtml(),
  _meta: { ui: { prefersBorder: true } },
};
