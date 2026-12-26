import { type FormEvent, useState } from 'react';
import { type AdapterStatus, isAdapterAvailable, serviceName } from '../api.js';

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
  input: 'Notion 주소 또는 ID',
  find: '문서 찾기',
  legend: '읽을 문서 선택',
  descendants: '하위 페이지 포함',
  drillDown: '하위 페이지 보기',
  back: '상위 페이지로',
};
const COPY: Record<string, Copy> = {
  notion: NOTION_COPY,
  gdrive: {
    input: 'Google Drive 주소 또는 ID',
    find: '항목 찾기',
    legend: '읽을 파일과 폴더 선택',
    descendants: '하위 항목 포함',
    drillDown: '하위 항목 보기',
    back: '상위 폴더로',
    hint: '파일, 폴더, 공유 드라이브 주소나 ID를 입력하세요. 내 드라이브 주소나 root를 입력하면 Google Drive가 알려 준 실제 폴더 ID로 저장됩니다.',
  },
};
const TYPE_LABELS: Record<string, string> = {
  page: '페이지',
  database: '데이터베이스',
  folder: '폴더',
  file: '파일',
};
const DORMANT =
  '이 서비스를 지금 사용할 수 없어 범위가 멈춰 있습니다. 저장해도 그대로 유지되며, 원하면 제거할 수 있습니다. 서비스가 다시 연결되면 사용할 수 있습니다.';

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
  onSave,
  saveLabel,
  disabled,
  initialRules = [],
}: {
  adapters: readonly AdapterStatus[];
  browse: BrowseScope;
  onSave: (rules: ScopeRuleInput[]) => Promise<void>;
  saveLabel: string;
  disabled?: boolean;
  initialRules?: readonly ScopeRuleInput[];
}) {
  const available = adapters.filter(isAdapterAvailable);
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState('');
  const adapterId = available.some(({ id }) => id === chosen) ? chosen : (available[0]?.id ?? '');
  // Each browse level remembers the service that produced it, so its IDs never reach another one.
  const [trees, setTrees] = useState<{ adapterId: string; tree: ScopeTree }[]>([]);
  const [treeAdapter, setTreeAdapter] = useState(adapterId);
  if (treeAdapter !== adapterId) {
    // The effective service changed, also when a status reload made the chosen one unavailable.
    setTreeAdapter(adapterId);
    setTrees([]);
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

  function renderTreeNode(node: ScopeNode, canBrowse: boolean) {
    const key = keyOf(adapterId, node.resourceId);
    const selection = selected.get(key);
    const widenable = canIncludeDescendants(adapterId, node.resourceType);
    return (
      <li key={key}>
        <label>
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
          {node.title || node.resourceId}
        </label>{' '}
        · {TYPE_LABELS[node.resourceType] ?? node.resourceType}{' '}
        {widenable && (
          <label>
            <input
              type="checkbox"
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
          <button type="button" onClick={() => loadTree(node.resourceId, true)}>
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
    const ownerCopy = COPY[owner] ?? NOTION_COPY;
    return (
      <li key={key} data-rule={key}>
        {serviceName(owner, adapters)} · {label}
        {label !== node.resourceId && (
          <>
            {' '}
            · <code>{node.resourceId}</code>
          </>
        )}{' '}
        · {TYPE_LABELS[node.resourceType] ?? node.resourceType}
        {dormant && includeDescendants && ` · ${ownerCopy.descendants}`}
        {dormant && <> · 사용할 수 없음</>}{' '}
        {widenable && (
          <label>
            <input
              type="checkbox"
              checked={includeDescendants}
              onChange={(event) =>
                update(key, { ...selection, includeDescendants: event.target.checked })
              }
            />
            {ownerCopy.descendants}
          </label>
        )}{' '}
        <button type="button" onClick={() => update(key, undefined)}>
          제거
        </button>
        {dormant && <p>{DORMANT}</p>}
      </li>
    );
  }

  return (
    <>
      {available.length === 0 ? (
        <p>
          지금 범위를 추가할 수 있는 서비스가 없습니다. 대시보드에서 Notion이나 Google Drive를
          연결하세요.
        </p>
      ) : (
        <form onSubmit={submitBrowse}>
          <label>
            서비스{' '}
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
          </label>{' '}
          <label>
            {copy.input} <input key={adapterId} name="url" required disabled={locked} />
          </label>{' '}
          <button type="submit" disabled={locked}>
            {copy.find}
          </button>
          {copy.hint && <p>{copy.hint}</p>}
        </form>
      )}
      {tree && (
        <fieldset disabled={locked}>
          <legend>{copy.legend}</legend>
          {trees.length > 1 && (
            <button type="button" onClick={() => setTrees((current) => current.slice(0, -1))}>
              {copy.back}
            </button>
          )}
          <ul>{renderTreeNode(tree.root, false)}</ul>
          {tree.children.length > 0 && (
            <ul>{tree.children.map((child) => renderTreeNode(child, true))}</ul>
          )}
        </fieldset>
      )}
      {(selected.size > 0 || initialRules.length > 0) && (
        <fieldset disabled={locked}>
          <legend>
            선택한 범위 ({selected.size}/{MAX_RULES})
          </legend>
          <ul>{Array.from(selected, ([key, selection]) => renderSelection(key, selection))}</ul>
          {selected.size === 0 && (
            <p>
              저장하려면 범위를 하나 이상 고르세요. 모든 범위를 없애려면 규칙 철회나 세션 전체
              철회를 사용하세요.
            </p>
          )}
          <button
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
