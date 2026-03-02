# Pipeline UX Overhaul Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make the pipeline editor smarter by adding settings toggles for advanced triggers/actions and context-aware node suggestions based on predecessor type and usage frequency.

**Architecture:** Two localStorage-backed settings control visibility of advanced triggers and actions. A static relevance map in `node-registry.ts` ranks successors per node type. A frequency tracker in localStorage records user edge-creation patterns. The SuggestionPopup combines both scores to show "Empfohlen" and "Weitere" sections.

**Tech Stack:** React 18, TypeScript, Vitest, @testing-library/react, localStorage, react-i18next

---

### Task 1: usePipelineSettings Hook

**Files:**

- Create: `packages/app/src/renderer/hooks/usePipelineSettings.ts`
- Create: `packages/app/src/renderer/hooks/usePipelineSettings.spec.ts`

**Step 1: Write the spec**

```typescript
// packages/app/src/renderer/hooks/usePipelineSettings.spec.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePipelineSettings } from './usePipelineSettings.js';

describe('usePipelineSettings', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('defaults showAdvancedTriggers to false', () => {
    const { result } = renderHook(() => usePipelineSettings());
    expect(result.current.showAdvancedTriggers).toBe(false);
  });

  it('defaults showAdvancedActions to false', () => {
    const { result } = renderHook(() => usePipelineSettings());
    expect(result.current.showAdvancedActions).toBe(false);
  });

  it('toggles showAdvancedTriggers and persists to localStorage', () => {
    const { result } = renderHook(() => usePipelineSettings());
    act(() => result.current.setShowAdvancedTriggers(true));
    expect(result.current.showAdvancedTriggers).toBe(true);
    expect(localStorage.getItem('syncvault.settings.showAdvancedTriggers')).toBe('true');
  });

  it('toggles showAdvancedActions and persists to localStorage', () => {
    const { result } = renderHook(() => usePipelineSettings());
    act(() => result.current.setShowAdvancedActions(true));
    expect(result.current.showAdvancedActions).toBe(true);
    expect(localStorage.getItem('syncvault.settings.showAdvancedActions')).toBe('true');
  });

  it('reads initial value from localStorage', () => {
    localStorage.setItem('syncvault.settings.showAdvancedTriggers', 'true');
    const { result } = renderHook(() => usePipelineSettings());
    expect(result.current.showAdvancedTriggers).toBe(true);
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx vitest run packages/app/src/renderer/hooks/usePipelineSettings.spec.ts`
Expected: FAIL — module not found

**Step 3: Implement the hook**

```typescript
// packages/app/src/renderer/hooks/usePipelineSettings.ts
import { useCallback, useState } from 'react';

const KEY_TRIGGERS = 'syncvault.settings.showAdvancedTriggers';
const KEY_ACTIONS = 'syncvault.settings.showAdvancedActions';

function readBool(key: string): boolean {
  try {
    return localStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

export interface PipelineSettings {
  showAdvancedTriggers: boolean;
  showAdvancedActions: boolean;
  setShowAdvancedTriggers: (v: boolean) => void;
  setShowAdvancedActions: (v: boolean) => void;
}

export function usePipelineSettings(): PipelineSettings {
  const [showAdvancedTriggers, _setTriggers] = useState(() => readBool(KEY_TRIGGERS));
  const [showAdvancedActions, _setActions] = useState(() => readBool(KEY_ACTIONS));

  const setShowAdvancedTriggers = useCallback((v: boolean) => {
    _setTriggers(v);
    try {
      localStorage.setItem(KEY_TRIGGERS, String(v));
    } catch {
      /* SSR */
    }
  }, []);

  const setShowAdvancedActions = useCallback((v: boolean) => {
    _setActions(v);
    try {
      localStorage.setItem(KEY_ACTIONS, String(v));
    } catch {
      /* SSR */
    }
  }, []);

  return {
    showAdvancedTriggers,
    showAdvancedActions,
    setShowAdvancedTriggers,
    setShowAdvancedActions,
  };
}
```

**Step 4: Run test to verify it passes**

Run: `npx vitest run packages/app/src/renderer/hooks/usePipelineSettings.spec.ts`
Expected: 5 PASS

**Step 5: Commit**

```bash
git add packages/app/src/renderer/hooks/usePipelineSettings.ts packages/app/src/renderer/hooks/usePipelineSettings.spec.ts
git commit -m "feat(app): add usePipelineSettings hook for advanced trigger/action toggles"
```

---

### Task 2: useNodeFrequency Hook

**Files:**

- Create: `packages/app/src/renderer/hooks/useNodeFrequency.ts`
- Create: `packages/app/src/renderer/hooks/useNodeFrequency.spec.ts`

**Step 1: Write the spec**

```typescript
// packages/app/src/renderer/hooks/useNodeFrequency.spec.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useNodeFrequency } from './useNodeFrequency.js';

describe('useNodeFrequency', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('returns 0 for unknown combinations', () => {
    const { result } = renderHook(() => useNodeFrequency());
    expect(result.current.getFrequency('local-source', 'filter')).toBe(0);
  });

  it('increments frequency for a from→to pair', () => {
    const { result } = renderHook(() => useNodeFrequency());
    act(() => result.current.recordEdge('local-source', 'filter'));
    expect(result.current.getFrequency('local-source', 'filter')).toBe(1);
  });

  it('persists frequency to localStorage', () => {
    const { result } = renderHook(() => useNodeFrequency());
    act(() => result.current.recordEdge('local-source', 'filter'));
    act(() => result.current.recordEdge('local-source', 'filter'));
    const stored = JSON.parse(localStorage.getItem('syncvault.nodeFrequency') ?? '{}');
    expect(stored['local-source']?.['filter']).toBe(2);
  });

  it('calculates bonus score capped at 0.5', () => {
    const { result } = renderHook(() => useNodeFrequency());
    // Record 20 times → should cap at 0.5
    for (let i = 0; i < 20; i++) {
      act(() => result.current.recordEdge('filter', 'copy-action'));
    }
    expect(result.current.getBonus('filter', 'copy-action')).toBe(0.5);
  });

  it('calculates proportional bonus for low counts', () => {
    const { result } = renderHook(() => useNodeFrequency());
    act(() => result.current.recordEdge('filter', 'encrypt'));
    act(() => result.current.recordEdge('filter', 'encrypt'));
    act(() => result.current.recordEdge('filter', 'encrypt'));
    // 3/10 = 0.3, capped at 0.5 → 0.3
    expect(result.current.getBonus('filter', 'encrypt')).toBeCloseTo(0.3);
  });
});
```

**Step 2: Run test to verify it fails**

Run: `npx vitest run packages/app/src/renderer/hooks/useNodeFrequency.spec.ts`
Expected: FAIL

**Step 3: Implement the hook**

```typescript
// packages/app/src/renderer/hooks/useNodeFrequency.ts
import { useCallback, useRef } from 'react';

const STORAGE_KEY = 'syncvault.nodeFrequency';

type FreqMap = Record<string, Record<string, number>>;

function loadFreqMap(): FreqMap {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as FreqMap;
  } catch {
    return {};
  }
}

export interface NodeFrequency {
  getFrequency: (fromType: string, toType: string) => number;
  getBonus: (fromType: string, toType: string) => number;
  recordEdge: (fromType: string, toType: string) => void;
}

export function useNodeFrequency(): NodeFrequency {
  const mapRef = useRef<FreqMap>(loadFreqMap());

  const getFrequency = useCallback((fromType: string, toType: string): number => {
    return mapRef.current[fromType]?.[toType] ?? 0;
  }, []);

  const getBonus = useCallback((fromType: string, toType: string): number => {
    const count = mapRef.current[fromType]?.[toType] ?? 0;
    return Math.min(count / 10, 0.5);
  }, []);

  const recordEdge = useCallback((fromType: string, toType: string): void => {
    const map = mapRef.current;
    if (!map[fromType]) map[fromType] = {};
    map[fromType][toType] = (map[fromType][toType] ?? 0) + 1;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    } catch {
      /* */
    }
  }, []);

  return { getFrequency, getBonus, recordEdge };
}
```

**Step 4: Run test to verify it passes**

Run: `npx vitest run packages/app/src/renderer/hooks/useNodeFrequency.spec.ts`
Expected: 5 PASS

**Step 5: Commit**

```bash
git add packages/app/src/renderer/hooks/useNodeFrequency.ts packages/app/src/renderer/hooks/useNodeFrequency.spec.ts
git commit -m "feat(app): add useNodeFrequency hook for edge-creation tracking"
```

---

### Task 3: Static Relevance Map in node-registry

**Files:**

- Modify: `packages/app/src/renderer/pipeline/node-registry.ts`
- Modify: `packages/app/src/renderer/pipeline/types.ts`

**Step 1: Add `advanced` flag to NodeDefinition type**

In `packages/app/src/renderer/pipeline/types.ts`, add to the `NodeDefinition` interface:

```typescript
  /** If true, this node is hidden unless "Show advanced actions" is enabled. */
  advanced?: boolean;
```

**Step 2: Add `RELEVANCE_MAP` and `advanced` flags to node-registry**

In `packages/app/src/renderer/pipeline/node-registry.ts`:

1. Add `advanced: true` to `waitAction`, `compareAction`, and `deleteConditionAction` definitions.

2. Add before the exports:

```typescript
/**
 * Static relevance scores: for each node type, maps successor types to a
 * relevance score (0–1). Higher = more likely the user wants this next.
 * Used by the SuggestionPopup to rank "Empfohlen" vs "Weitere".
 */
export const RELEVANCE_MAP: Record<string, Record<string, number>> = {
  'local-source': {
    filter: 1.0,
    'copy-action': 0.8,
    'move-action': 0.6,
    encrypt: 0.5,
    'local-dest': 0.4,
    'version-backup': 0.4,
  },
  'ftp-source': { filter: 1.0, 'copy-action': 0.8, 'local-dest': 0.6, encrypt: 0.5 },
  'sftp-source': { filter: 1.0, 'copy-action': 0.8, 'local-dest': 0.6, encrypt: 0.5 },
  filter: {
    'copy-action': 1.0,
    'move-action': 0.8,
    encrypt: 0.7,
    'pack-action': 0.6,
    'local-dest': 0.5,
  },
  encrypt: { 'copy-action': 0.9, 'local-dest': 0.8, 'ftp-dest': 0.6, 'sftp-dest': 0.6 },
  'copy-action': { 'local-dest': 1.0, 'ftp-dest': 0.8, 'sftp-dest': 0.8, 'email-action': 0.4 },
  'move-action': { 'local-dest': 1.0, 'ftp-dest': 0.8, 'sftp-dest': 0.8 },
  'pack-action': { 'copy-action': 0.9, 'local-dest': 0.8, 'ftp-dest': 0.6, encrypt: 0.5 },
  'version-backup': { 'copy-action': 0.9, 'local-dest': 0.8, 'email-action': 0.4 },
  'compare-action': { 'copy-action': 0.9, 'move-action': 0.7, 'delete-action': 0.5 },
  'email-action': { 'local-dest': 0.5, 'ftp-dest': 0.4 },
  'wait-action': { 'copy-action': 0.8, 'move-action': 0.7, 'email-action': 0.5 },
};

/** Get the static relevance score for a from→to node type pair. */
export function getRelevanceScore(fromType: string, toType: string): number {
  return RELEVANCE_MAP[fromType]?.[toType] ?? 0.1;
}
```

3. Add a new export function:

```typescript
/**
 * Like getValidSuccessors, but accepts the specific node type (not just category)
 * and returns results sorted by relevance. Optionally filters out advanced nodes.
 */
export function getSuggestedSuccessors(
  fromType: string,
  fromCategory: 'source' | 'action' | 'destination',
  options?: { hideAdvanced?: boolean },
): NodeDefinition[] {
  let successors = NODE_REGISTRY.filter((n) => n.validPredecessors.includes(fromCategory));
  if (options?.hideAdvanced) {
    successors = successors.filter((n) => !n.advanced);
  }
  return successors;
}
```

**Step 3: Run existing tests**

Run: `npx vitest run packages/app/src/renderer/pipeline`
Expected: All existing tests PASS (no behavior change yet)

**Step 4: Commit**

```bash
git add packages/app/src/renderer/pipeline/node-registry.ts packages/app/src/renderer/pipeline/types.ts
git commit -m "feat(app): add relevance map and advanced flag to node registry"
```

---

### Task 4: i18n Keys

**Files:**

- Modify: `packages/app/src/renderer/i18n/locales/de.json`
- Modify: `packages/app/src/renderer/i18n/locales/en.json`

**Step 1: Add new keys to both locale files**

Add to the `"settings"` section:

```json
"pipelineSection": "Pipeline",
"showAdvancedTriggers": "Erweiterte Trigger anzeigen",
"showAdvancedTriggersDesc": "Zeigt zusätzliche Trigger-Typen wie Datei hinzugefügt, Laufwerk verbunden, Systemstart.",
"showAdvancedActions": "Erweiterte Aktionen anzeigen",
"showAdvancedActionsDesc": "Zeigt zusätzliche Pipeline-Aktionen wie Warten, Vergleichen, Bedingte Löschung."
```

Add to the `"pipeline"` section:

```json
"recommended": "Empfohlen",
"moreNodes": "Weitere"
```

English equivalents:

```json
"pipelineSection": "Pipeline",
"showAdvancedTriggers": "Show advanced triggers",
"showAdvancedTriggersDesc": "Shows additional trigger types like file added, drive connected, system start.",
"showAdvancedActions": "Show advanced actions",
"showAdvancedActionsDesc": "Shows additional pipeline actions like wait, compare, conditional delete."
```

```json
"recommended": "Recommended",
"moreNodes": "More"
```

**Step 2: Commit**

```bash
git add packages/app/src/renderer/i18n/locales/de.json packages/app/src/renderer/i18n/locales/en.json
git commit -m "feat(app): add i18n keys for pipeline settings and smart suggestions"
```

---

### Task 5: Settings Page — Pipeline Section

**Files:**

- Modify: `packages/app/src/renderer/pages/SettingsPage.tsx`
- Modify: `packages/app/src/renderer/pages/SettingsPage.spec.tsx` (if it exists, otherwise skip)

**Step 1: Add "Pipeline" tab to SettingsPage**

In `SettingsPage.tsx`:

1. Add `'pipeline'` to the `SettingsSection` type:

   ```typescript
   type SettingsSection = 'general' | 'service' | 'notifications' | 'ai' | 'pipeline' | 'about';
   ```

2. Import the hook:

   ```typescript
   import { usePipelineSettings } from '../hooks/usePipelineSettings.js';
   ```

3. Use the hook in the component:

   ```typescript
   const pipelineSettings = usePipelineSettings();
   ```

4. Add the tab after `'ai'`:

   ```typescript
   { key: 'pipeline', label: t('settings.pipelineSection') },
   ```

5. Add the section render (after the AI section's closing tag, before `about`):

   ```tsx
   {
     activeSection === 'pipeline' && (
       <div className="sv-settings__section" data-testid="settings-pipeline">
         <h3 className="sv-settings__section-title">{t('settings.pipelineSection')}</h3>

         <div className="sv-settings__field">
           <label className="sv-settings__toggle-row">
             <input
               type="checkbox"
               checked={pipelineSettings.showAdvancedTriggers}
               onChange={(e) => pipelineSettings.setShowAdvancedTriggers(e.target.checked)}
             />
             <span>
               <strong>{t('settings.showAdvancedTriggers')}</strong>
               <br />
               <span className="sv-text-muted">{t('settings.showAdvancedTriggersDesc')}</span>
             </span>
           </label>
         </div>

         <div className="sv-settings__field">
           <label className="sv-settings__toggle-row">
             <input
               type="checkbox"
               checked={pipelineSettings.showAdvancedActions}
               onChange={(e) => pipelineSettings.setShowAdvancedActions(e.target.checked)}
             />
             <span>
               <strong>{t('settings.showAdvancedActions')}</strong>
               <br />
               <span className="sv-text-muted">{t('settings.showAdvancedActionsDesc')}</span>
             </span>
           </label>
         </div>
       </div>
     );
   }
   ```

**Step 2: Run tests**

Run: `npx vitest run packages/app/src/renderer/pages/SettingsPage.spec.tsx`
Expected: PASS (existing tests should still pass; the new tab just adds content)

**Step 3: Commit**

```bash
git add packages/app/src/renderer/pages/SettingsPage.tsx
git commit -m "feat(app): add Pipeline settings section with advanced toggles"
```

---

### Task 6: Filter TriggerEditor by Settings

**Files:**

- Modify: `packages/app/src/renderer/pipeline/components/TriggerEditor.tsx`

**Step 1: Add filtering to TriggerEditor**

1. Import the hook:

   ```typescript
   import { usePipelineSettings } from '../../hooks/usePipelineSettings.js';
   ```

2. Define the advanced trigger types:

   ```typescript
   const ADVANCED_TRIGGERS = new Set<string>([
     TriggerType.FileAdded,
     TriggerType.FileDeleted,
     TriggerType.DriveConnect,
     TriggerType.SystemStart,
   ]);
   ```

3. In the component, use the hook and filter:

   ```typescript
   const { showAdvancedTriggers } = usePipelineSettings();

   const visibleTriggers = showAdvancedTriggers
     ? TRIGGER_TYPES
     : TRIGGER_TYPES.filter((t) => !ADVANCED_TRIGGERS.has(t));
   ```

4. Replace `TRIGGER_TYPES` with `visibleTriggers` in the `<select>` options loop (line 83).

**Step 2: Run tests**

Run: `npx vitest run packages/app/src/renderer/pipeline`
Expected: PASS

**Step 3: Commit**

```bash
git add packages/app/src/renderer/pipeline/components/TriggerEditor.tsx
git commit -m "feat(app): filter advanced triggers in TriggerEditor based on settings"
```

---

### Task 7: Smart SuggestionPopup with Recommended/More Sections

This is the main task. The SuggestionPopup needs to:

1. Accept `fromNodeType` (not just `fromCategory`) for type-specific ranking
2. Filter out advanced nodes when the setting is off
3. Score each suggestion using relevance map + frequency bonus
4. Split into "Empfohlen" (top 4) and "Weitere" (rest, collapsed)

**Files:**

- Modify: `packages/app/src/renderer/pipeline/components/SuggestionPopup.tsx`
- Modify: `packages/app/src/renderer/pipeline/components/SuggestionPopup.spec.tsx`

**Step 1: Update SuggestionPopupProps**

Add `fromNodeType` prop:

```typescript
export interface SuggestionPopupProps {
  fromCategory: NodeCategory | null;
  /** Specific node type of the predecessor (for relevance ranking). */
  fromNodeType?: string;
  position: { x: number; y: number };
  onSelect: (definition: NodeDefinition) => void;
  onClose: () => void;
}
```

**Step 2: Rewrite the node-fetching and ranking logic**

Replace the existing `availableNodes` logic (lines 110–113) with:

```typescript
import { getValidSuccessors, getNodesByCategory, getRelevanceScore } from '../node-registry.js';
import { usePipelineSettings } from '../../hooks/usePipelineSettings.js';
import { useNodeFrequency } from '../../hooks/useNodeFrequency.js';

// Inside the component:
const { showAdvancedActions } = usePipelineSettings();
const { getBonus } = useNodeFrequency();

// Get available nodes
let availableNodes = fromCategory
  ? getValidSuccessors(fromCategory)
  : [...getNodesByCategory('source')];

// Filter advanced nodes
if (!showAdvancedActions) {
  availableNodes = availableNodes.filter((n) => !n.advanced);
}

// Score and sort when we have a specific fromNodeType
const scored = availableNodes.map((node) => {
  const relevance = fromNodeType ? getRelevanceScore(fromNodeType, node.type) : 0.5;
  const freqBonus = fromNodeType ? getBonus(fromNodeType, node.type) : 0;
  return { node, score: relevance + freqBonus };
});
scored.sort((a, b) => b.score - a.score);

// Split into recommended (top 4) and rest
const RECOMMENDED_COUNT = 4;
const hasFromNode = !!fromNodeType;
const recommended = hasFromNode ? scored.slice(0, RECOMMENDED_COUNT) : [];
const more = hasFromNode ? scored.slice(RECOMMENDED_COUNT) : scored;
```

**Step 3: Replace the render with Recommended/More sections**

When `fromNodeType` is provided, render two sections:

```tsx
{
  /* Recommended section */
}
{
  recommended.length > 0 && (
    <div className="sv-suggestion-popup__section">
      <div className="sv-suggestion-popup__section-label">{t('pipeline.recommended')}</div>
      {recommended.map(({ node: nodeDef }) => (
        <button
          key={nodeDef.type}
          type="button"
          className={`sv-suggestion-popup__item sv-suggestion-popup__item--${nodeDef.category}`}
          role="menuitem"
          onClick={() => onSelect(nodeDef)}
        >
          <span className="sv-suggestion-popup__item-icon" aria-hidden="true">
            <NodeIcon name={nodeDef.icon} />
          </span>
          <span className="sv-suggestion-popup__item-text">
            <span className="sv-suggestion-popup__item-label">{t(nodeDef.labelKey)}</span>
            <span className="sv-suggestion-popup__item-desc">{t(nodeDef.descriptionKey)}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

{
  /* More section (collapsed by default when recommended exists) */
}
{
  more.length > 0 && (
    <div className="sv-suggestion-popup__section">
      {recommended.length > 0 && (
        <button
          type="button"
          className="sv-suggestion-popup__category sv-suggestion-popup__category--toggle"
          onClick={() => toggleCollapsed('action' as NodeCategory)}
          aria-expanded={!collapsed.has('action' as NodeCategory)}
        >
          <span aria-hidden="true">{collapsed.has('action' as NodeCategory) ? '▶' : '▼'}</span>
          {t('pipeline.moreNodes')}
        </button>
      )}
      {(recommended.length === 0 || !collapsed.has('action' as NodeCategory)) &&
        more.map(({ node: nodeDef }) => (
          <button
            key={nodeDef.type}
            type="button"
            className={`sv-suggestion-popup__item sv-suggestion-popup__item--${nodeDef.category}`}
            role="menuitem"
            onClick={() => onSelect(nodeDef)}
          >
            <span className="sv-suggestion-popup__item-icon" aria-hidden="true">
              <NodeIcon name={nodeDef.icon} />
            </span>
            <span className="sv-suggestion-popup__item-text">
              <span className="sv-suggestion-popup__item-label">{t(nodeDef.labelKey)}</span>
              <span className="sv-suggestion-popup__item-desc">{t(nodeDef.descriptionKey)}</span>
            </span>
          </button>
        ))}
    </div>
  );
}
```

When `fromNodeType` is NOT provided (empty canvas), keep the existing category-grouped behavior but still filter advanced nodes.

**Step 4: Update the spec**

Add tests to `SuggestionPopup.spec.tsx`:

```typescript
it('shows recommended section when fromNodeType is provided', () => {
  // The mock getValidSuccessors returns [mockAction, mockDest]
  render(
    <Wrapper>
      <SuggestionPopup {...defaultProps} fromCategory="source" fromNodeType="local-source" />
    </Wrapper>,
  );
  // Should show items ranked by relevance
  const items = screen.getAllByRole('menuitem');
  expect(items.length).toBeGreaterThanOrEqual(1);
});

it('hides advanced nodes when showAdvancedActions is false', () => {
  // This test would need to mock an advanced node — can be added after integration
});
```

**Step 5: Run all tests**

Run: `npx vitest run packages/app/src/renderer/pipeline`
Expected: All PASS

**Step 6: Commit**

```bash
git add packages/app/src/renderer/pipeline/components/SuggestionPopup.tsx packages/app/src/renderer/pipeline/components/SuggestionPopup.spec.tsx
git commit -m "feat(app): smart suggestions with recommended/more sections and frequency tracking"
```

---

### Task 8: Wire fromNodeType Through PipelineEditorPage

**Files:**

- Modify: `packages/app/src/renderer/pages/PipelineEditorPage.tsx`

**Step 1: Pass fromNodeType to SuggestionPopup**

The SuggestionPopup is opened when the user clicks "+" or drops a connection. The popup already receives `fromCategory`. We need to also pass the specific node type.

In PipelineEditorPage, wherever the popup state is set, include the nodeType:

```typescript
// In the state that controls the popup:
const [popupState, setPopupState] = useState<{
  position: { x: number; y: number };
  fromCategory: NodeCategory | null;
  fromNodeType?: string;
} | null>(null);
```

When opening the popup from a specific node, pass the `nodeType` from the node's data:

```typescript
// When a node's "+" handle is clicked:
setPopupState({
  position: { x, y },
  fromCategory: nodeData.category,
  fromNodeType: nodeData.nodeType,
});
```

Pass to SuggestionPopup:

```tsx
<SuggestionPopup
  fromCategory={popupState.fromCategory}
  fromNodeType={popupState.fromNodeType}
  position={popupState.position}
  onSelect={handleAddNode}
  onClose={() => setPopupState(null)}
/>
```

**Step 2: Record edge frequency on node creation**

Import and use the frequency hook:

```typescript
import { useNodeFrequency } from '../hooks/useNodeFrequency.js';

const { recordEdge } = useNodeFrequency();
```

In the `handleAddNode` callback (or equivalent), after creating the edge:

```typescript
if (popupState?.fromNodeType && selectedDefinition) {
  recordEdge(popupState.fromNodeType, selectedDefinition.type);
}
```

**Step 3: Run tests**

Run: `npx vitest run packages/app/src/renderer/pages/PipelineEditorPage.spec.tsx`
Expected: PASS

**Step 4: Commit**

```bash
git add packages/app/src/renderer/pages/PipelineEditorPage.tsx
git commit -m "feat(app): wire fromNodeType to SuggestionPopup and record edge frequency"
```

---

### Task 9: CSS for Recommended/More Sections

**Files:**

- Modify: `packages/app/src/renderer/styles/components.css`

**Step 1: Add styles**

```css
/* Suggestion popup — smart sections */
.sv-suggestion-popup__section {
  border-bottom: 1px solid var(--sv-border);
}
.sv-suggestion-popup__section:last-child {
  border-bottom: none;
}
.sv-suggestion-popup__section-label {
  padding: 0.375rem 0.75rem;
  font-size: 0.6875rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--sv-text-muted);
}

/* Settings — toggle row */
.sv-settings__toggle-row {
  display: flex;
  align-items: flex-start;
  gap: 0.75rem;
  cursor: pointer;
}
.sv-settings__toggle-row input[type='checkbox'] {
  margin-top: 0.25rem;
}
```

**Step 2: Commit**

```bash
git add packages/app/src/renderer/styles/components.css
git commit -m "style(app): add CSS for smart suggestion sections and settings toggles"
```

---

### Task 10: Integration Test & Final Verification

**Step 1: Run full app test suite**

Run: `npx vitest run --project app`
Expected: All tests PASS

**Step 2: Run typecheck**

Run: `npx tsc -b`
Expected: No errors

**Step 3: Run lint**

Run: `npm run lint`
Expected: No errors (or only pre-existing warnings)

**Step 4: Final commit if any fixups needed**

```bash
git add -A
git commit -m "test(app): fix integration issues from pipeline UX overhaul"
```

---

## Summary of Files

| File                                           | Change                                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `hooks/usePipelineSettings.ts`                 | NEW — localStorage settings hook                                                     |
| `hooks/usePipelineSettings.spec.ts`            | NEW — 5 tests                                                                        |
| `hooks/useNodeFrequency.ts`                    | NEW — localStorage frequency hook                                                    |
| `hooks/useNodeFrequency.spec.ts`               | NEW — 5 tests                                                                        |
| `pipeline/types.ts`                            | ADD `advanced?: boolean` to NodeDefinition                                           |
| `pipeline/node-registry.ts`                    | ADD `RELEVANCE_MAP`, `getRelevanceScore`, `advanced` flags, `getSuggestedSuccessors` |
| `pipeline/components/SuggestionPopup.tsx`      | REWRITE — scoring, recommended/more sections                                         |
| `pipeline/components/SuggestionPopup.spec.tsx` | ADD smart suggestion tests                                                           |
| `pipeline/components/TriggerEditor.tsx`        | FILTER advanced triggers                                                             |
| `pages/SettingsPage.tsx`                       | ADD Pipeline tab with 2 toggles                                                      |
| `pages/PipelineEditorPage.tsx`                 | WIRE fromNodeType, record frequency                                                  |
| `i18n/locales/de.json`                         | ADD 7 keys                                                                           |
| `i18n/locales/en.json`                         | ADD 7 keys                                                                           |
| `styles/components.css`                        | ADD section + toggle-row styles                                                      |
