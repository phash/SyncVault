# Pipeline Editor Upgrade Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Resolve issues #50–#53 by adding inline node config, full-width canvas, grid snap, auto-layout, undo/redo, and context-aware trigger filtering.

**Architecture:** The NodeConfigPanel's field-rendering logic is extracted into a reusable `NodeConfigFields` component. PipelineNode renders this inline when expanded. The fixed side panel is removed, giving the canvas 100% width. ReactFlow's built-in snapToGrid handles grid snap. Dagre provides auto-layout. A custom `useUndoRedo` hook manages history. A `VALID_TRIGGER_EVENTS` map in node-registry drives context-aware trigger filtering.

**Tech Stack:** React 18, TypeScript, @xyflow/react v12, @dagrejs/dagre, Vitest, @testing-library/react

---

### Task 1: Install @dagrejs/dagre

**Files:**

- Modify: `packages/app/package.json`

**Step 1: Install the dependency**

```bash
cd packages/app && npm install @dagrejs/dagre && npm install -D @types/dagre
```

**Step 2: Verify installation**

```bash
node -e "require('@dagrejs/dagre')"
```

**Step 3: Commit**

```bash
git add packages/app/package.json package-lock.json
git commit -m "chore(app): add @dagrejs/dagre for auto-layout"
```

---

### Task 2: Extract NodeConfigFields Component

**Files:**

- Create: `packages/app/src/renderer/pipeline/components/NodeConfigFields.tsx`
- Create: `packages/app/src/renderer/pipeline/components/NodeConfigFields.spec.tsx`
- Modify: `packages/app/src/renderer/pipeline/components/NodeConfigPanel.tsx`
- Modify: `packages/app/src/renderer/pipeline/components/index.ts`

**Step 1: Write the spec**

```typescript
// packages/app/src/renderer/pipeline/components/NodeConfigFields.spec.tsx
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { NodeConfigFields } from './NodeConfigFields.js';

vi.mock('../node-registry.js', () => ({
  getNodeDefinition: vi.fn(),
}));
import { getNodeDefinition } from '../node-registry.js';

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

describe('NodeConfigFields', () => {
  beforeEach(() => {
    vi.mocked(getNodeDefinition).mockReturnValue(undefined);
  });

  it('shows empty message when no fields defined', () => {
    render(
      <Wrapper>
        <NodeConfigFields
          nodeId="n1"
          nodeType="local-source"
          config={{}}
          onChange={vi.fn()}
          onSave={vi.fn()}
          onCancel={vi.fn()}
        />
      </Wrapper>,
    );
    expect(screen.getByText(/Keine Konfiguration/i)).toBeInTheDocument();
  });

  it('renders a text input for text field type', () => {
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <Wrapper>
        <NodeConfigFields
          nodeId="n1"
          nodeType="local-source"
          config={{}}
          onChange={vi.fn()}
          onSave={vi.fn()}
          onCancel={vi.fn()}
        />
      </Wrapper>,
    );
    const input = document.getElementById('cfg-n1-host');
    expect(input).toBeInTheDocument();
    expect((input as HTMLInputElement).type).toBe('text');
  });

  it('calls onChange when field value changes', () => {
    const onChange = vi.fn();
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text' },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <Wrapper>
        <NodeConfigFields
          nodeId="n1"
          nodeType="local-source"
          config={{}}
          onChange={onChange}
          onSave={vi.fn()}
          onCancel={vi.fn()}
        />
      </Wrapper>,
    );
    const input = document.getElementById('cfg-n1-host') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'test' } });
    expect(onChange).toHaveBeenCalledWith({ host: 'test' });
  });

  it('shows validation error when required field is empty on save', () => {
    const onSave = vi.fn();
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      icon: 'folder',
      configFields: [
        { key: 'path', labelKey: 'pipeline.config.path', type: 'path', required: true },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <Wrapper>
        <NodeConfigFields
          nodeId="n1"
          nodeType="local-source"
          config={{}}
          onChange={vi.fn()}
          onSave={onSave}
          onCancel={vi.fn()}
        />
      </Wrapper>,
    );
    fireEvent.click(screen.getByText('Übernehmen'));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('calls onSave with config when validation passes', () => {
    const onSave = vi.fn();
    vi.mocked(getNodeDefinition).mockReturnValue({
      type: 'local-source',
      category: 'source',
      labelKey: 'pipeline.nodes.localSource',
      icon: 'folder',
      configFields: [
        { key: 'host', labelKey: 'pipeline.config.host', type: 'text' },
      ],
      validPredecessors: [],
      validSuccessors: [],
    });
    render(
      <Wrapper>
        <NodeConfigFields
          nodeId="n1"
          nodeType="local-source"
          config={{ host: 'example.com' }}
          onChange={vi.fn()}
          onSave={onSave}
          onCancel={vi.fn()}
        />
      </Wrapper>,
    );
    fireEvent.click(screen.getByText('Übernehmen'));
    expect(onSave).toHaveBeenCalledWith({ host: 'example.com' });
  });
});
```

**Step 2: Create NodeConfigFields component**

Extract the field-rendering logic from `NodeConfigPanel.tsx` (the `renderFieldInput` function, validation logic, and field layout) into a standalone component.

```typescript
// packages/app/src/renderer/pipeline/components/NodeConfigFields.tsx
import React, { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getNodeDefinition } from '../node-registry.js';
import type { ConfigField } from '../types.js';

export interface NodeConfigFieldsProps {
  nodeId: string;
  nodeType: string;
  config: Record<string, unknown>;
  onChange: (config: Record<string, unknown>) => void;
  onSave: (config: Record<string, unknown>) => void;
  onCancel: () => void;
  /** If true, hides Apply/Cancel buttons (parent manages save). */
  hideButtons?: boolean;
  /** Compact layout for inline rendering inside nodes. */
  compact?: boolean;
}

function configToStr(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

export function NodeConfigFields({
  nodeId,
  nodeType,
  config,
  onChange,
  onSave,
  onCancel,
  hideButtons,
  compact,
}: NodeConfigFieldsProps): React.JSX.Element {
  const { t } = useTranslation();
  const definition = getNodeDefinition(nodeType);
  const fields = definition?.configFields ?? [];
  const [localConfig, setLocalConfig] = useState<Record<string, unknown>>({ ...config });
  const [validationErrors, setValidationErrors] = useState<Set<string>>(new Set());

  const handleChange = useCallback(
    (key: string, value: unknown) => {
      const next = { ...localConfig, [key]: value };
      setLocalConfig(next);
      setValidationErrors((prev) => {
        const n = new Set(prev);
        n.delete(key);
        return n;
      });
      onChange(next);
    },
    [localConfig, onChange],
  );

  const handleSave = useCallback(() => {
    const errors = new Set<string>();
    for (const field of fields) {
      if (field.required) {
        const val = localConfig[field.key];
        if (val === undefined || val === null || val === '') {
          errors.add(field.key);
        }
      }
    }
    if (errors.size > 0) {
      setValidationErrors(errors);
      return;
    }
    onSave(localConfig);
  }, [localConfig, fields, onSave]);

  const handleBrowse = useCallback(
    async (key: string) => {
      const dir = await window.syncvault?.dialog?.openDirectory?.();
      if (dir) handleChange(key, dir);
    },
    [handleChange],
  );

  // Filter fields by dependsOn
  const visibleFields = fields.filter((f) => {
    if (!f.dependsOn) return true;
    return localConfig[f.dependsOn.key] === f.dependsOn.value;
  });

  const primaryFields = visibleFields.filter((f) => f.section !== 'advanced');
  const advancedFields = visibleFields.filter((f) => f.section === 'advanced');

  const renderField = (field: ConfigField): React.JSX.Element => {
    const id = `cfg-${nodeId}-${field.key}`;
    const hasError = validationErrors.has(field.key);

    if (field.type === 'checkbox') {
      return (
        <div key={field.key} className="sv-node-config-panel__field">
          <label className="sv-node-config-panel__checkbox-label" htmlFor={id}>
            <input
              type="checkbox"
              id={id}
              checked={Boolean(localConfig[field.key] ?? field.defaultValue ?? false)}
              onChange={(e) => handleChange(field.key, e.target.checked)}
            />
            {t(field.labelKey)}
          </label>
        </div>
      );
    }

    if (field.type === 'select') {
      return (
        <div key={field.key} className="sv-node-config-panel__field">
          <label htmlFor={id}>{t(field.labelKey)}</label>
          <select
            id={id}
            value={configToStr(localConfig[field.key] ?? field.defaultValue ?? '')}
            onChange={(e) => handleChange(field.key, e.target.value)}
          >
            {field.options?.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.labelKey)}
              </option>
            ))}
          </select>
        </div>
      );
    }

    if (field.type === 'path') {
      return (
        <div key={field.key} className="sv-node-config-panel__field">
          <label htmlFor={id}>
            {t(field.labelKey)}
            {field.required && <span className="sv-node-config-panel__required">*</span>}
          </label>
          <div className="sv-node-config-panel__path-row">
            <input
              type="text"
              id={id}
              className={hasError ? 'sv-input--error' : ''}
              value={configToStr(localConfig[field.key])}
              onChange={(e) => handleChange(field.key, e.target.value)}
              placeholder={field.placeholder}
            />
            <button
              type="button"
              className="sv-btn sv-btn--ghost sv-node-config-panel__browse"
              onClick={() => void handleBrowse(field.key)}
              aria-label={t('common.browse')}
            >
              …
            </button>
          </div>
          {hasError && (
            <div className="sv-node-config-panel__error" role="alert">
              {t('pipeline.config.requiredField')}
            </div>
          )}
        </div>
      );
    }

    // text, number, password
    return (
      <div key={field.key} className="sv-node-config-panel__field">
        <label htmlFor={id}>
          {t(field.labelKey)}
          {field.required && <span className="sv-node-config-panel__required">*</span>}
        </label>
        <input
          type={field.type}
          id={id}
          className={hasError ? 'sv-input--error' : ''}
          value={configToStr(localConfig[field.key] ?? field.defaultValue ?? '')}
          onChange={(e) => {
            const v =
              field.type === 'number'
                ? e.target.value === ''
                  ? ''
                  : Number(e.target.value)
                : e.target.value;
            handleChange(field.key, v);
          }}
          placeholder={field.placeholder}
        />
        {hasError && (
          <div className="sv-node-config-panel__error" role="alert">
            {t('pipeline.config.requiredField')}
          </div>
        )}
      </div>
    );
  };

  if (fields.length === 0) {
    return (
      <div className={compact ? 'sv-node-config-fields--compact' : 'sv-node-config-fields'}>
        <p className="sv-node-config-panel__empty">{t('pipeline.config.noConfig')}</p>
        {!hideButtons && (
          <div className="sv-node-config-panel__actions">
            <button type="button" className="sv-btn sv-btn--ghost" onClick={onCancel}>
              {t('common.cancel')}
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={compact ? 'sv-node-config-fields--compact' : 'sv-node-config-fields'}>
      <div className="sv-node-config-panel__fields">
        {primaryFields.map(renderField)}
      </div>
      {advancedFields.length > 0 && (
        <details className="sv-node-config-panel__advanced">
          <summary>{t('pipeline.config.advanced')}</summary>
          {advancedFields.map(renderField)}
        </details>
      )}
      {!hideButtons && (
        <div className="sv-node-config-panel__actions">
          <button type="button" className="sv-btn sv-btn--ghost" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button type="button" className="sv-btn sv-btn--primary" onClick={handleSave}>
            {t('common.apply')}
          </button>
        </div>
      )}
    </div>
  );
}
```

**Step 3: Refactor NodeConfigPanel to use NodeConfigFields**

In `NodeConfigPanel.tsx`, replace the inline field rendering with:

```tsx
import { NodeConfigFields } from './NodeConfigFields.js';

// In the render, replace the fields section with:
<NodeConfigFields
  nodeId={nodeId}
  nodeType={data.nodeType}
  config={data.config}
  onChange={(cfg) => {
    /* update local state */
  }}
  onSave={(cfg) => {
    onUpdate(nodeId, cfg);
    onClose();
  }}
  onCancel={onCancel ?? onClose}
/>;
```

Keep the dialog wrapper, header, and close button in NodeConfigPanel. Only the fields + buttons move to NodeConfigFields.

**Step 4: Export from index.ts**

Add to `packages/app/src/renderer/pipeline/components/index.ts`:

```typescript
export { NodeConfigFields } from './NodeConfigFields.js';
```

**Step 5: Run tests**

```bash
npx vitest run packages/app/src/renderer/pipeline/components/NodeConfigFields.spec.ts
npx vitest run packages/app/src/renderer/pipeline/components/NodeConfigPanel.spec.tsx
```

**Step 6: Commit**

```bash
git add packages/app/src/renderer/pipeline/components/NodeConfigFields.tsx packages/app/src/renderer/pipeline/components/NodeConfigFields.spec.tsx packages/app/src/renderer/pipeline/components/NodeConfigPanel.tsx packages/app/src/renderer/pipeline/components/index.ts
git commit -m "refactor(app): extract NodeConfigFields from NodeConfigPanel"
```

---

### Task 3: Add Expanded State to PipelineNode (Inline Config)

**Files:**

- Modify: `packages/app/src/renderer/pipeline/components/PipelineNode.tsx`
- Modify: `packages/app/src/renderer/pipeline/types.ts`

**Step 1: Extend PipelineEditorContext**

In `PipelineNode.tsx`, the `PipelineEditorContext` currently provides `{ onDeleteNode, unconnectedNodeIds }`. Extend it:

```typescript
interface PipelineEditorContextValue {
  onDeleteNode: (nodeId: string) => void;
  unconnectedNodeIds: Set<string>;
  expandedNodeId: string | null;
  onExpandNode: (nodeId: string | null) => void;
  onNodeConfigUpdate: (nodeId: string, config: Record<string, unknown>) => void;
  onNodeConfigCancel: (nodeId: string) => void;
}
```

**Step 2: Add inline config rendering to PipelineNode**

When `expandedNodeId === node.id`, render `<NodeConfigFields>` below the header:

```tsx
import { NodeConfigFields } from './NodeConfigFields.js';

// Inside PipelineNode render:
const { expandedNodeId, onExpandNode, onNodeConfigUpdate, onNodeConfigCancel } =
  useContext(PipelineEditorContext);
const isExpanded = expandedNodeId === id;

// After the existing node content, before the output handle:
{
  isExpanded && (
    <div className="sv-pipeline-node__inline-config">
      <NodeConfigFields
        nodeId={id}
        nodeType={data.nodeType}
        config={data.config}
        compact
        onChange={() => {}}
        onSave={(cfg) => onNodeConfigUpdate(id, cfg)}
        onCancel={() => onNodeConfigCancel(id)}
      />
    </div>
  );
}
```

Add `sv-pipeline-node--expanded` class when expanded.

**Step 3: Run tests**

```bash
npx vitest run packages/app/src/renderer/pipeline
```

**Step 4: Commit**

```bash
git add packages/app/src/renderer/pipeline/components/PipelineNode.tsx packages/app/src/renderer/pipeline/types.ts
git commit -m "feat(app): add expanded inline config state to PipelineNode (#50)"
```

---

### Task 4: Update PipelineEditorPage — Remove Side Panel, Use Inline Config

**Files:**

- Modify: `packages/app/src/renderer/pages/PipelineEditorPage.tsx`

**Step 1: Replace selectedNodeId with expandedNodeId**

- Remove the `NodeConfigPanel` render block (lines 829–838)
- Replace `selectedNodeId` state with `expandedNodeId`
- Update `onNodeClick`: instead of `setSelectedNodeId(node.id)`, call `setExpandedNodeId(node.id)`
- Update `PipelineEditorContext.Provider` value to include `expandedNodeId`, `onExpandNode`, `onNodeConfigUpdate`, `onNodeConfigCancel`
- Keep `pendingNodeId` logic: when a new node is added with config fields, auto-expand it

**Step 2: Make canvas full-width**

Remove any code that reserves space for the right panel. The workspace should be:

```tsx
<div className="sv-pipeline-editor__workspace">
  <NodeSidebar />
  <div className="sv-canvas" data-testid="pipeline-canvas" ...>
    <ReactFlow ... />
  </div>
</div>
```

No fixed-width right column.

**Step 3: Add grid snap**

Add to the ReactFlow component:

```tsx
<ReactFlow
  snapToGrid
  snapGrid={[20, 20]}
  // ... existing props ...
/>
```

**Step 4: Run tests**

```bash
npx vitest run packages/app/src/renderer/pages/PipelineEditorPage
```

**Step 5: Commit**

```bash
git add packages/app/src/renderer/pages/PipelineEditorPage.tsx
git commit -m "feat(app): inline node config, remove side panel, add grid snap (#50, #51)"
```

---

### Task 5: Auto-Layout with Dagre

**Files:**

- Create: `packages/app/src/renderer/pipeline/auto-layout.ts`
- Create: `packages/app/src/renderer/pipeline/auto-layout.spec.ts`

**Step 1: Write the spec**

```typescript
// packages/app/src/renderer/pipeline/auto-layout.spec.ts
import { describe, it, expect } from 'vitest';
import type { Node, Edge } from '@xyflow/react';
import { computeLayout } from './auto-layout.js';

describe('computeLayout', () => {
  it('returns repositioned nodes for a simple chain', () => {
    const nodes: Node[] = [
      { id: 'a', position: { x: 0, y: 0 }, data: {} },
      { id: 'b', position: { x: 0, y: 0 }, data: {} },
    ];
    const edges: Edge[] = [{ id: 'e1', source: 'a', target: 'b' }];
    const result = computeLayout(nodes, edges);
    expect(result).toHaveLength(2);
    // Node 'a' should be to the left of 'b' (LR layout)
    const posA = result.find((n) => n.id === 'a')!.position;
    const posB = result.find((n) => n.id === 'b')!.position;
    expect(posA.x).toBeLessThan(posB.x);
  });

  it('preserves node data', () => {
    const nodes: Node[] = [{ id: 'a', position: { x: 0, y: 0 }, data: { label: 'test' } }];
    const result = computeLayout(nodes, []);
    expect(result[0]!.data).toEqual({ label: 'test' });
  });

  it('handles empty input', () => {
    expect(computeLayout([], [])).toEqual([]);
  });
});
```

**Step 2: Implement auto-layout**

```typescript
// packages/app/src/renderer/pipeline/auto-layout.ts
import Dagre from '@dagrejs/dagre';
import type { Node, Edge } from '@xyflow/react';

const NODE_WIDTH = 220;
const NODE_HEIGHT = 80;

export function computeLayout(nodes: Node[], edges: Edge[]): Node[] {
  if (nodes.length === 0) return [];

  const g = new Dagre.graphlib.Graph().setDefaultEdgeLabel(() => ({}));
  g.setGraph({ rankdir: 'LR', nodesep: 80, ranksep: 280, marginx: 40, marginy: 40 });

  for (const node of nodes) {
    g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }
  for (const edge of edges) {
    g.setEdge(edge.source, edge.target);
  }

  Dagre.layout(g);

  return nodes.map((node) => {
    const pos = g.node(node.id);
    return {
      ...node,
      position: {
        x: (pos?.x ?? 0) - NODE_WIDTH / 2,
        y: (pos?.y ?? 0) - NODE_HEIGHT / 2,
      },
    };
  });
}
```

**Step 3: Run tests**

```bash
npx vitest run packages/app/src/renderer/pipeline/auto-layout.spec.ts
```

**Step 4: Commit**

```bash
git add packages/app/src/renderer/pipeline/auto-layout.ts packages/app/src/renderer/pipeline/auto-layout.spec.ts
git commit -m "feat(app): add Dagre auto-layout function for pipeline nodes"
```

---

### Task 6: useUndoRedo Hook

**Files:**

- Create: `packages/app/src/renderer/hooks/useUndoRedo.ts`
- Create: `packages/app/src/renderer/hooks/useUndoRedo.spec.ts`

**Step 1: Write the spec**

```typescript
// packages/app/src/renderer/hooks/useUndoRedo.spec.ts
import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useUndoRedo } from './useUndoRedo.js';

interface TestState {
  value: number;
}

describe('useUndoRedo', () => {
  it('starts with empty history', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    expect(result.current.canUndo).toBe(false);
    expect(result.current.canRedo).toBe(false);
  });

  it('pushes state and enables undo', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push({ value: 1 }));
    act(() => result.current.push({ value: 2 }));
    expect(result.current.canUndo).toBe(true);
  });

  it('undo returns previous state', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push({ value: 1 }));
    act(() => result.current.push({ value: 2 }));
    let undone: TestState | undefined;
    act(() => {
      undone = result.current.undo();
    });
    expect(undone).toEqual({ value: 1 });
    expect(result.current.canRedo).toBe(true);
  });

  it('redo returns next state', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push({ value: 1 }));
    act(() => result.current.push({ value: 2 }));
    act(() => {
      result.current.undo();
    });
    let redone: TestState | undefined;
    act(() => {
      redone = result.current.redo();
    });
    expect(redone).toEqual({ value: 2 });
  });

  it('push after undo clears redo stack', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>());
    act(() => result.current.push({ value: 1 }));
    act(() => result.current.push({ value: 2 }));
    act(() => {
      result.current.undo();
    });
    act(() => result.current.push({ value: 3 }));
    expect(result.current.canRedo).toBe(false);
  });

  it('respects max history size', () => {
    const { result } = renderHook(() => useUndoRedo<TestState>(3));
    act(() => result.current.push({ value: 1 }));
    act(() => result.current.push({ value: 2 }));
    act(() => result.current.push({ value: 3 }));
    act(() => result.current.push({ value: 4 }));
    // Only 3 entries, so undo 3 times then canUndo should be false
    act(() => {
      result.current.undo();
    });
    act(() => {
      result.current.undo();
    });
    act(() => {
      result.current.undo();
    });
    expect(result.current.canUndo).toBe(false);
  });
});
```

**Step 2: Implement the hook**

```typescript
// packages/app/src/renderer/hooks/useUndoRedo.ts
import { useCallback, useRef, useState } from 'react';

export interface UndoRedoApi<T> {
  push: (state: T) => void;
  undo: () => T | undefined;
  redo: () => T | undefined;
  canUndo: boolean;
  canRedo: boolean;
}

export function useUndoRedo<T>(maxSize = 50): UndoRedoApi<T> {
  const undoStack = useRef<T[]>([]);
  const redoStack = useRef<T[]>([]);
  const [, forceUpdate] = useState(0);

  const push = useCallback(
    (state: T) => {
      undoStack.current.push(state);
      if (undoStack.current.length > maxSize) {
        undoStack.current.shift();
      }
      redoStack.current = [];
      forceUpdate((n) => n + 1);
    },
    [maxSize],
  );

  const undo = useCallback((): T | undefined => {
    const state = undoStack.current.pop();
    if (state !== undefined) {
      redoStack.current.push(state);
    }
    forceUpdate((n) => n + 1);
    // Return the NEW top of undo stack (the state to restore to)
    return undoStack.current[undoStack.current.length - 1];
  }, []);

  const redo = useCallback((): T | undefined => {
    const state = redoStack.current.pop();
    if (state !== undefined) {
      undoStack.current.push(state);
    }
    forceUpdate((n) => n + 1);
    return state;
  }, []);

  return {
    push,
    undo,
    redo,
    canUndo: undoStack.current.length > 1,
    canRedo: redoStack.current.length > 0,
  };
}
```

**Step 3: Run tests**

```bash
npx vitest run packages/app/src/renderer/hooks/useUndoRedo.spec.ts
```

**Step 4: Commit**

```bash
git add packages/app/src/renderer/hooks/useUndoRedo.ts packages/app/src/renderer/hooks/useUndoRedo.spec.ts
git commit -m "feat(app): add useUndoRedo hook with history stack"
```

---

### Task 7: Wire Auto-Layout + Undo/Redo into PipelineEditorPage + Toolbar

**Files:**

- Modify: `packages/app/src/renderer/pages/PipelineEditorPage.tsx`
- Modify: `packages/app/src/renderer/pipeline/components/PipelineToolbar.tsx`

**Step 1: Add props to PipelineToolbar**

Add to `PipelineToolbarProps`:

```typescript
onAutoLayout?: () => void;
onUndo?: () => void;
onRedo?: () => void;
canUndo?: boolean;
canRedo?: boolean;
```

Add buttons in the toolbar (between name input and save area):

```tsx
{
  onAutoLayout && (
    <button
      type="button"
      className="sv-btn sv-btn--ghost"
      onClick={onAutoLayout}
      title={t('pipeline.autoLayout')}
    >
      ⊞ {t('pipeline.autoLayout')}
    </button>
  );
}
{
  onUndo && (
    <button
      type="button"
      className="sv-btn sv-btn--ghost"
      onClick={onUndo}
      disabled={!canUndo}
      title={t('pipeline.undo')}
      aria-label={t('pipeline.undo')}
    >
      ↶
    </button>
  );
}
{
  onRedo && (
    <button
      type="button"
      className="sv-btn sv-btn--ghost"
      onClick={onRedo}
      disabled={!canRedo}
      title={t('pipeline.redo')}
      aria-label={t('pipeline.redo')}
    >
      ↷
    </button>
  );
}
```

**Step 2: Wire in PipelineEditorPage**

```typescript
import { computeLayout } from '../pipeline/auto-layout.js';
import { useUndoRedo } from '../hooks/useUndoRedo.js';

// Inside component:
const history = useUndoRedo<{ nodes: Node[]; edges: Edge[] }>();

// Push snapshot on significant changes (handleAddNode, onConnect, handleDeleteNodeConfirm):
history.push({ nodes: [...nodes], edges: [...edges] });

// Auto-layout handler:
const handleAutoLayout = useCallback(() => {
  history.push({ nodes: [...nodes], edges: [...edges] });
  const realNodes = nodes.filter((n) => n.type !== 'addNode');
  const realEdges = edges.filter(
    (e) => !e.source.startsWith('add-node') && !e.target.startsWith('add-node'),
  );
  const layouted = computeLayout(realNodes, realEdges);
  setNodes([...layouted, ...nodes.filter((n) => n.type === 'addNode')]);
  setIsDirty(true);
}, [nodes, edges, history, setNodes]);

// Undo handler:
const handleUndo = useCallback(() => {
  const state = history.undo();
  if (state) {
    setNodes(state.nodes);
    setEdges(state.edges);
  }
}, [history, setNodes, setEdges]);

// Redo handler:
const handleRedo = useCallback(() => {
  const state = history.redo();
  if (state) {
    setNodes(state.nodes);
    setEdges(state.edges);
  }
}, [history, setNodes, setEdges]);

// Keyboard shortcuts (useEffect):
useEffect(() => {
  const handler = (e: KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
      e.preventDefault();
      handleUndo();
    }
    if ((e.ctrlKey || e.metaKey) && ((e.key === 'z' && e.shiftKey) || e.key === 'y')) {
      e.preventDefault();
      handleRedo();
    }
  };
  document.addEventListener('keydown', handler);
  return () => document.removeEventListener('keydown', handler);
}, [handleUndo, handleRedo]);
```

Pass to toolbar:

```tsx
<PipelineToolbar
  ...existing props...
  onAutoLayout={handleAutoLayout}
  onUndo={handleUndo}
  onRedo={handleRedo}
  canUndo={history.canUndo}
  canRedo={history.canRedo}
/>
```

**Step 3: Run tests**

```bash
npx vitest run packages/app/src/renderer/pages/PipelineEditorPage
npx vitest run packages/app/src/renderer/pipeline/components/PipelineToolbar
```

**Step 4: Commit**

```bash
git add packages/app/src/renderer/pages/PipelineEditorPage.tsx packages/app/src/renderer/pipeline/components/PipelineToolbar.tsx
git commit -m "feat(app): add auto-layout, undo/redo to pipeline editor (#52)"
```

---

### Task 8: VALID_TRIGGER_EVENTS Map in node-registry

**Files:**

- Modify: `packages/app/src/renderer/pipeline/node-registry.ts`

**Step 1: Add the map**

After `RELEVANCE_MAP`, add:

```typescript
/**
 * Maps action types to their valid file-watcher events.
 * Used to filter trigger options based on pipeline context.
 */
export const VALID_TRIGGER_EVENTS: Record<string, string[]> = {
  'copy-action': ['on-create', 'on-change'],
  'move-action': ['on-create'],
  'delete-action': ['on-delete'],
  'delete-condition-action': ['on-delete'],
  'pack-action': ['on-create', 'on-change'],
  encrypt: ['on-create', 'on-change'],
  'version-backup': ['on-change'],
  filter: ['on-create', 'on-change', 'on-delete'],
  'compare-action': ['on-create', 'on-change'],
  'wait-action': ['on-create', 'on-change', 'on-delete'],
  'email-action': ['on-create', 'on-change', 'on-delete'],
};

/** Get valid file-watcher events for a set of action types in a pipeline. */
export function getValidTriggerEvents(actionTypes: string[]): string[] {
  if (actionTypes.length === 0) return ['on-create', 'on-change', 'on-delete'];
  const union = new Set<string>();
  for (const type of actionTypes) {
    const events = VALID_TRIGGER_EVENTS[type];
    if (events) events.forEach((e) => union.add(e));
  }
  return union.size > 0 ? Array.from(union) : ['on-create', 'on-change', 'on-delete'];
}
```

**Step 2: Run tests**

```bash
npx vitest run packages/app/src/renderer/pipeline
```

**Step 3: Commit**

```bash
git add packages/app/src/renderer/pipeline/node-registry.ts
git commit -m "feat(app): add VALID_TRIGGER_EVENTS map for context-aware triggers (#53)"
```

---

### Task 9: Filter TriggerEditor by Action Context

**Files:**

- Modify: `packages/app/src/renderer/pipeline/components/TriggerEditor.tsx`

**Step 1: Accept action types as a prop**

Add an optional prop to TriggerEditor:

```typescript
interface TriggerEditorProps {
  triggers: TriggerConfig[];
  onChange: (triggers: TriggerConfig[]) => void;
  /** Action types in the pipeline, for filtering file-watcher sub-events. */
  actionTypes?: string[];
}
```

**Step 2: Use getValidTriggerEvents to filter**

```typescript
import { getValidTriggerEvents } from '../node-registry.js';

// Inside the component:
const validEvents = getValidTriggerEvents(actionTypes ?? []);

// When rendering file-watcher sub-event options, filter by validEvents
// (This depends on how sub-events are currently rendered)
```

**Step 3: Pass actionTypes from PipelineEditorPage**

In PipelineEditorPage, compute action types from nodes and pass to TriggerEditor:

```typescript
const actionTypes = useMemo(() => {
  return nodes
    .filter((n) => n.type !== 'addNode' && (n.data as PipelineNodeData).category === 'action')
    .map((n) => (n.data as PipelineNodeData).nodeType);
}, [nodes]);

<TriggerEditor
  triggers={metadata.triggers}
  actionTypes={actionTypes}
  onChange={...}
/>
```

**Step 4: Run tests**

```bash
npx vitest run packages/app/src/renderer/pipeline
```

**Step 5: Commit**

```bash
git add packages/app/src/renderer/pipeline/components/TriggerEditor.tsx packages/app/src/renderer/pages/PipelineEditorPage.tsx
git commit -m "feat(app): filter trigger events by action context in TriggerEditor (#53)"
```

---

### Task 10: i18n Keys

**Files:**

- Modify: `packages/app/src/renderer/i18n/locales/de.json`
- Modify: `packages/app/src/renderer/i18n/locales/en.json`

**Step 1: Add keys to both locale files**

Add to the `"pipeline"` section:

German:

```json
"autoLayout": "Auto-Anordnen",
"undo": "Rückgängig",
"redo": "Wiederholen"
```

English:

```json
"autoLayout": "Auto Layout",
"undo": "Undo",
"redo": "Redo"
```

**Step 2: Commit**

```bash
git add packages/app/src/renderer/i18n/locales/de.json packages/app/src/renderer/i18n/locales/en.json
git commit -m "feat(app): add i18n keys for auto-layout, undo, redo"
```

---

### Task 11: CSS Updates

**Files:**

- Modify: `packages/app/src/renderer/styles/components.css`

**Step 1: Add expanded node styles**

```css
/* Expanded node — inline config */
.sv-pipeline-node--expanded {
  min-width: 320px;
  z-index: 10;
}
.sv-pipeline-node__inline-config {
  padding: var(--sv-space-3) var(--sv-space-4);
  border-top: 1px solid var(--sv-border);
}
.sv-node-config-fields--compact .sv-node-config-panel__field {
  margin-bottom: var(--sv-space-2);
}
.sv-node-config-fields--compact .sv-node-config-panel__actions {
  padding-top: var(--sv-space-2);
}
```

**Step 2: Commit**

```bash
git add packages/app/src/renderer/styles/components.css
git commit -m "style(app): add CSS for expanded inline node config"
```

---

### Task 12: Integration Test & Final Verification

**Step 1: Run full app test suite**

```bash
npx vitest run --project app
```

**Step 2: TypeScript check**

```bash
npx tsc -b
```

**Step 3: Lint**

```bash
npm run lint
```

**Step 4: Fix any issues, commit**

```bash
git add -A
git commit -m "test(app): fix integration issues from pipeline editor upgrade"
```

---

## Summary of Files

| File                                            | Change                                        |
| ----------------------------------------------- | --------------------------------------------- |
| `hooks/useUndoRedo.ts`                          | NEW — undo/redo history hook                  |
| `hooks/useUndoRedo.spec.ts`                     | NEW — 6 tests                                 |
| `pipeline/auto-layout.ts`                       | NEW — Dagre layout function                   |
| `pipeline/auto-layout.spec.ts`                  | NEW — 3 tests                                 |
| `pipeline/components/NodeConfigFields.tsx`      | NEW — extracted config field component        |
| `pipeline/components/NodeConfigFields.spec.tsx` | NEW — 5 tests                                 |
| `pipeline/components/NodeConfigPanel.tsx`       | REFACTOR — delegates to NodeConfigFields      |
| `pipeline/components/PipelineNode.tsx`          | ADD expanded inline config rendering          |
| `pipeline/components/PipelineToolbar.tsx`       | ADD auto-layout + undo/redo buttons           |
| `pipeline/components/TriggerEditor.tsx`         | FILTER events by action context               |
| `pipeline/components/index.ts`                  | EXPORT NodeConfigFields                       |
| `pipeline/node-registry.ts`                     | ADD VALID_TRIGGER_EVENTS map                  |
| `pages/PipelineEditorPage.tsx`                  | REWRITE — inline config, grid snap, undo/redo |
| `i18n/locales/de.json` + `en.json`              | ADD 3 keys                                    |
| `styles/components.css`                         | ADD expanded node + compact field styles      |
| `packages/app/package.json`                     | ADD @dagrejs/dagre dependency                 |
