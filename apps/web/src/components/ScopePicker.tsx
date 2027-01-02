import { type FormEvent, useId, useState } from 'react';
import { type AdapterStatus, isAdapterAvailable, serviceName } from '../api.js';
import { ResourceLabel, typeLabel } from './ResourceLabel.js';

export type ScopeNode = {
  resourceId: string;
  resourceType: string;
  title: string;
  hasChildren: boolean;
};
export type ScopeTree = { root: ScopeNode; children: ScopeNode[] };
export type ScopeSelector = {
  resourceId: string;
  resourceType: string;
  includeDescendants: boolean;
};
/** One rule of a unified multi-service save: { rules: [{ adapterId, selector, displayLabel }] }. */
export type ScopeRuleInput = {
  adapterId: string;
  selector: ScopeSelector;
  displayLabel: string;
};
export type BrowseScope = (adapterId: string, url: string) => Promise<ScopeTree | null>;

export type SearchScope = (adapterId: string, query: string) => Promise<ScopeNode[] | null>;

export const MAX_RULES = 100;

type Selection = {
  adapterId: string;
  node: ScopeNode;
  includeDescendants: boolean;
  /** The preloaded rule, serialized unchanged while its descendant setting is unchanged. */
  original?: ScopeRuleInput;
};

type Copy = {
  input: string;
  find: string;
  legend: string;
  descendants: string;
  drillDown: string;
  back: string;
  hint?: string;
};

const NOTION_COPY: Copy = {
  input: 'Notion URL or ID',
  find: 'Find pages',
  legend: 'Select pages to read',
  descendants: 'Include subpages',
  drillDown: 'Show subpages',
  back: 'Back to parent page',
};
const COPY: Record<string, Copy> = {
  notion: NOTION_COPY,
  gdrive: {
    input: 'Google Drive URL or ID',
    find: 'Find items',
    legend: 'Select files and folders to read',
    descendants: 'Include contents',
    drillDown: 'Show contents',
    back: 'Back to parent folder',
    hint: 'Enter the URL or ID of a file, folder, or shared drive. If you enter a My Drive URL or root, ScopeMCP saves the actual folder ID returned by Google Drive.',
  },
};
const DORMANT =
  'This service cannot be used right now, so its scopes are paused. They stay as they are when you save, and you can remove them. They work again when the service is reconnected.';

/** The service's wording for a scope that also covers everything below the item. */
export function descendantsLabel(adapterId: string) {
  return (COPY[adapterId] ?? NOTION_COPY).descendants;
}

const keyOf = (adapterId: string, resourceId: string) => JSON.stringify([adapterId, resourceId]);

/** Drive files have no descendants. Notion pages and databases and Drive folders do. */
function canIncludeDescendants(adapterId: string, resourceType: string) {
  return adapterId !== 'gdrive' || resourceType === 'folder';
}

function fromRule(rule: ScopeRuleInput): Selection {
  const { adapterId, selector, displayLabel } = rule;
  return {
    adapterId,
    node: {
      resourceId: selector.resourceId,
      resourceType: selector.resourceType,
      title: displayLabel,
      hasChildren: false,
    },
    includeDescendants: selector.includeDescendants,
    // Only the fields a save accepts, even when the caller passes stored rule rows.
    original: {
      adapterId,
      selector: {
        resourceId: selector.resourceId,
        resourceType: selector.resourceType,
        includeDescendants: selector.includeDescendants,
      },
      displayLabel,
    },
  };
}

function toRule(selection: Selection): ScopeRuleInput {
  const { adapterId, node, includeDescendants, original } = selection;
  if (original && original.selector.includeDescendants === includeDescendants) {
    // Unchanged preloaded rules, including dormant ones, are sent exactly as received.
    return {
      adapterId,
      selector: { ...original.selector },
      displayLabel: original.displayLabel,
    };
  }
  return {
    adapterId,
    selector: { resourceId: node.resourceId, resourceType: node.resourceType, includeDescendants },
    displayLabel: original ? original.displayLabel : node.title || node.resourceId,
  };
}

export function ScopePicker({
  adapters,
  browse,
  search,
  onSave,
  saveLabel,
  disabled,
  initialRules = [],
}: {
  adapters: readonly AdapterStatus[];
  browse: BrowseScope;
  search?: SearchScope;
  onSave: (rules: ScopeRuleInput[]) => Promise<void>;
  saveLabel: string;
  disabled?: boolean;
  initialRules?: readonly ScopeRuleInput[];
}) {
  const hintId = useId();
  const available = adapters.filter(isAdapterAvailable);
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState('');
  const adapterId = available.some(({ id }) => id === chosen) ? chosen : (available[0]?.id ?? '');
  // Each browse level remembers the service that produced it, so its IDs never reach another one.
  const [trees, setTrees] = useState<{ adapterId: string; tree: ScopeTree }[]>([]);
  const [matches, setMatches] = useState<{ adapterId: string; nodes: ScopeNode[] }>();
  const [treeAdapter, setTreeAdapter] = useState(adapterId);
  if (treeAdapter !== adapterId) {
    // The effective service changed, also when a status reload made the chosen one unavailable.
    setTreeAdapter(adapterId);
    setTrees([]);
    setMatches(undefined);
  }
  const [selected, setSelected] = useState(
    () =>
      new Map(
        initialRules.map((rule) => [
          keyOf(rule.adapterId, rule.selector.resourceId),
          fromRule(rule),
        ]),
      ),
  );
  const level = trees.at(-1);
  const tree = level?.adapterId === adapterId ? level.tree : undefined;
  const copy = COPY[adapterId] ?? NOTION_COPY;
  const locked = busy || Boolean(disabled);
  const isAvailable = (id: string) => available.some((adapter) => adapter.id === id);

  function chooseAdapter(id: string) {
    // Selections of every service stay. Only the browse input and tree start over.
    setChosen(id);
    setTrees([]);
  }

  async function loadTree(url: string, drillDown: boolean) {
    if (!adapterId) return;
    const browsed = adapterId;
    setBusy(true);
    try {
      const next = await browse(browsed, url);
      if (!next) return;
      const entry = { adapterId: browsed, tree: next };
      setTrees((current) => {
        if (!drillDown) return [entry];
        // A drill-down only extends a tree of the same service.
        return current.at(-1)?.adapterId === browsed ? [...current, entry] : current;
      });
    } finally {
      setBusy(false);
    }
  }

  function submitBrowse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = new FormData(event.currentTarget).get('url');
    if (typeof url === 'string') void loadTree(url, false);
  }

  async function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = new FormData(event.currentTarget).get('query');
    if (!search || !adapterId || typeof query !== 'string' || !query.trim()) return;
    setBusy(true);
    setMatches(undefined);
    try {
      const nodes = await search(adapterId, query.trim());
      if (nodes) setMatches({ adapterId, nodes });
    } finally {
      setBusy(false);
    }
  }

  function update(key: string, selection: Selection | undefined) {
    setSelected((current) => {
      const next = new Map(current);
      if (selection) next.set(key, selection);
      else next.delete(key);
      return next;
    });
  }

  async function save() {
    if (selected.size < 1 || selected.size > MAX_RULES) return;
    setBusy(true);
    try {
      await onSave(Array.from(selected.values(), toRule));
    } finally {
      setBusy(false);
    }
  }

  function renderTreeNode(node: ScopeNode, canBrowse: boolean, drillDown = true) {
    const key = keyOf(adapterId, node.resourceId);
    const selection = selected.get(key);
    const widenable = canIncludeDescendants(adapterId, node.resourceType);
    const label = node.title || node.resourceId;
    return (
      <li key={key}>
        <label className="check row-main">
          <input
            type="checkbox"
            checked={Boolean(selection)}
            disabled={!selection && selected.size >= MAX_RULES}
            onChange={(event) =>
              update(
                key,
                event.target.checked ? { adapterId, node, includeDescendants: false } : undefined,
              )
            }
          />
          {label}
        </label>{' '}
        <span className="badge">{typeLabel(node.resourceType)}</span>{' '}
        {widenable && (
          <label className="check row-option">
            <input
              type="checkbox"
              aria-label={`${copy.descendants}: ${label}`}
              disabled={!selection}
              checked={selection?.includeDescendants ?? false}
              onChange={(event) =>
                selection && update(key, { ...selection, includeDescendants: event.target.checked })
              }
            />
            {copy.descendants}
          </label>
        )}{' '}
        {canBrowse && node.hasChildren && (
          <button
            className="small"
            type="button"
            aria-label={`${copy.drillDown}: ${label}`}
            onClick={() => loadTree(node.resourceId, drillDown)}
          >
            {copy.drillDown}
          </button>
        )}
      </li>
    );
  }

  function renderSelection(key: string, selection: Selection) {
    const { adapterId: owner, node, includeDescendants } = selection;
    const dormant = !isAvailable(owner);
    const widenable = !dormant && canIncludeDescendants(owner, node.resourceType);
    const label = node.title || node.resourceId;
    const descendants = descendantsLabel(owner);
    return (
      <li key={key} data-rule={key}>
        <ResourceLabel
          service={serviceName(owner, adapters)}
          title={node.title}
          resourceId={node.resourceId}
        >
          {' · '}
          {typeLabel(node.resourceType)}
          {dormant && includeDescendants && ` · ${descendants}`}
          {dormant && (
            <>
              {' '}
              <span className="badge warning">Unavailable</span>
            </>
          )}
        </ResourceLabel>{' '}
        {widenable && (
          <label className="check row-option">
            <input
              type="checkbox"
              aria-label={`${descendants}: ${label}`}
              checked={includeDescendants}
              onChange={(event) =>
                update(key, { ...selection, includeDescendants: event.target.checked })
              }
            />
            {descendants}
          </label>
        )}{' '}
        <button
          className="small danger"
          type="button"
          aria-label={`Remove ${label}`}
          onClick={() => update(key, undefined)}
        >
          Remove
        </button>
        {dormant && <p className="muted">{DORMANT}</p>}
      </li>
    );
  }

  return (
    <>
      {available.length === 0 ? (
        <p>
          No service can take new scopes right now. Connect Notion or Google Drive in the dashboard.
        </p>
      ) : (
        <div className="picker">
          <label className="field">
            Service
            <select
              value={adapterId}
              disabled={locked}
              onChange={(event) => chooseAdapter(event.target.value)}
            >
              {available.map(({ id }) => (
                <option key={id} value={id}>
                  {serviceName(id, adapters)}
                </option>
              ))}
            </select>
          </label>
          <form className="inline-form" onSubmit={submitBrowse}>
            <label className="field">
              {copy.input}
              <input
                key={adapterId}
                name="url"
                required
                disabled={locked}
                aria-describedby={copy.hint && hintId}
              />
            </label>
            <button type="submit" disabled={locked}>
              {copy.find}
            </button>
          </form>
          {search && (
            <form className="inline-form" onSubmit={submitSearch}>
              <label className="field">
                Search {serviceName(adapterId, adapters)} by title
                <input key={adapterId} name="query" required maxLength={100} disabled={locked} />
              </label>
              <button type="submit" disabled={locked}>
                Search
              </button>
            </form>
          )}
          {copy.hint && (
            <p className="muted" id={hintId}>
              {copy.hint}
            </p>
          )}
        </div>
      )}
      {matches?.adapterId === adapterId &&
        (matches.nodes.length > 0 ? (
          <fieldset disabled={locked}>
            <legend>Search results</legend>
            <ul className="rows">
              {matches.nodes.map((node) => renderTreeNode(node, true, false))}
            </ul>
          </fieldset>
        ) : (
          <p role="status">No matching items.</p>
        ))}
      {tree && (
        <fieldset disabled={locked}>
          <legend>{copy.legend}</legend>
          {trees.length > 1 && (
            <button
              className="small back"
              type="button"
              onClick={() => setTrees((current) => current.slice(0, -1))}
            >
              {copy.back}
            </button>
          )}
          <ul className="rows">{renderTreeNode(tree.root, false)}</ul>
          {tree.children.length > 0 && (
            <ul className="rows nested">
              {tree.children.map((child) => renderTreeNode(child, true))}
            </ul>
          )}
        </fieldset>
      )}
      {(selected.size > 0 || initialRules.length > 0) && (
        <fieldset disabled={locked}>
          <legend>
            Selected scopes ({selected.size}/{MAX_RULES})
          </legend>
          <ul className="rows">
            {Array.from(selected, ([key, selection]) => renderSelection(key, selection))}
          </ul>
          {selected.size === 0 && (
            <p>
              Select at least one scope to save. To remove all scopes, use Revoke this rule or
              Revoke entire session.
            </p>
          )}
          <button
            className="primary"
            type="button"
            onClick={save}
            disabled={selected.size < 1 || selected.size > MAX_RULES}
          >
            {saveLabel}
          </button>
        </fieldset>
      )}
    </>
  );
}
