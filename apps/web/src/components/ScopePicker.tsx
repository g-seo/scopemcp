import { type FormEvent, useState } from 'react';

export type ScopeNode = {
  resourceId: string;
  resourceType: string;
  title: string;
  hasChildren: boolean;
};
export type ScopeTree = { root: ScopeNode; children: ScopeNode[] };
export type ScopeRuleInput = {
  selector: { resourceId: string; resourceType: string; includeDescendants: boolean };
  displayLabel: string;
};
type Selection = { node: ScopeNode; includeDescendants: boolean };

export function ScopePicker({
  browse,
  onSave,
  saveLabel,
  disabled,
  initialRules = [],
}: {
  browse: (url: string) => Promise<ScopeTree | null>;
  onSave: (rules: ScopeRuleInput[]) => Promise<void>;
  saveLabel: string;
  disabled?: boolean;
  initialRules?: ScopeRuleInput[];
}) {
  const [busy, setBusy] = useState(false);
  const [trees, setTrees] = useState<ScopeTree[]>([]);
  const [selected, setSelected] = useState(
    () =>
      new Map<string, Selection>(
        initialRules.map(({ selector, displayLabel }) => [
          selector.resourceId,
          {
            node: {
              resourceId: selector.resourceId,
              resourceType: selector.resourceType,
              title: displayLabel,
              hasChildren: false,
            },
            includeDescendants: selector.includeDescendants,
          },
        ]),
      ),
  );
  const tree = trees.at(-1);

  async function loadTree(url: string, drillDown: boolean) {
    setBusy(true);
    try {
      const next = await browse(url);
      if (next) setTrees((current) => (drillDown ? [...current, next] : [next]));
    } finally {
      setBusy(false);
    }
  }

  function submitBrowse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = new FormData(event.currentTarget).get('url');
    if (typeof url === 'string') void loadTree(url, false);
  }

  function updateSelection(node: ScopeNode, selection: Selection | undefined) {
    setSelected((current) => {
      const next = new Map(current);
      if (selection) next.set(node.resourceId, selection);
      else next.delete(node.resourceId);
      return next;
    });
  }

  async function save() {
    setBusy(true);
    try {
      await onSave(
        Array.from(selected.values(), ({ node, includeDescendants }) => ({
          selector: {
            resourceId: node.resourceId,
            resourceType: node.resourceType,
            includeDescendants,
          },
          displayLabel: node.title || node.resourceId,
        })),
      );
    } finally {
      setBusy(false);
    }
  }

  function renderNode(node: ScopeNode, canBrowse: boolean) {
    const selection = selected.get(node.resourceId);
    return (
      <li key={node.resourceId}>
        <label>
          <input
            type="checkbox"
            checked={Boolean(selection)}
            disabled={!selection && selected.size >= 100}
            onChange={(event) =>
              updateSelection(
                node,
                event.target.checked ? { node, includeDescendants: false } : undefined,
              )
            }
          />
          {node.title || node.resourceId}
        </label>{' '}
        <label>
          <input
            type="checkbox"
            disabled={!selection}
            checked={selection?.includeDescendants ?? false}
            onChange={(event) =>
              updateSelection(node, { node, includeDescendants: event.target.checked })
            }
          />
          하위 페이지 포함
        </label>{' '}
        {canBrowse && node.hasChildren && (
          <button type="button" onClick={() => loadTree(node.resourceId, true)}>
            하위 페이지 보기
          </button>
        )}
      </li>
    );
  }

  return (
    <>
      <form onSubmit={submitBrowse}>
        <label>
          Notion 주소 또는 ID <input name="url" required disabled={busy || disabled} />
        </label>{' '}
        <button type="submit" disabled={busy || disabled}>
          문서 찾기
        </button>
      </form>
      {tree && (
        <fieldset disabled={busy || disabled}>
          <legend>읽을 문서 선택</legend>
          {trees.length > 1 && (
            <button type="button" onClick={() => setTrees((current) => current.slice(0, -1))}>
              상위 페이지로
            </button>
          )}
          <ul>{renderNode(tree.root, false)}</ul>
          {tree.children.length > 0 && (
            <ul>{tree.children.map((child) => renderNode(child, true))}</ul>
          )}
        </fieldset>
      )}
      {selected.size > 0 && (
        <fieldset disabled={busy || disabled}>
          <legend>선택한 문서 ({selected.size}/100)</legend>
          <ul>{[...selected.values()].map(({ node }) => renderNode(node, false))}</ul>
          <button type="button" onClick={save} disabled={selected.size > 100}>
            {saveLabel}
          </button>
        </fieldset>
      )}
    </>
  );
}
