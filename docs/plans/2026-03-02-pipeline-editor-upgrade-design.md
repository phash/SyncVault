# Pipeline Editor Upgrade — Design Document

**Goal:** Resolve issues #50–#53 by making the pipeline editor more intuitive:
inline node config, full-width canvas, grid snap, auto-layout, undo/redo, and
context-aware trigger lists.

## 1. Inline Node-Config (#50 + #51)

### Concept

Clicking a node expands it in-place: the node grows vertically and shows its
config fields directly below the header. The fixed right-side panel is removed
entirely, which also fixes #51 (canvas no longer clipped on the right).

### Node States

- **Normal:** Compact — header with icon, label, config-preview badge
- **Expanded:** Header + all config fields + action buttons (Cancel/Apply)
- Only one node may be expanded at a time

### State Management

- Click on node → set `expandedNodeId` in PipelineEditorContext
- Click Apply/Cancel → clear `expandedNodeId`
- Click other node or canvas background → collapse current, expand new
- Escape key → collapse

### Component Refactoring

- Extract config-field rendering logic from `NodeConfigPanel` into a reusable
  `NodeConfigFields` component (fields, validation, handleChange)
- `PipelineNode` renders `<NodeConfigFields>` inline when expanded
- `NodeConfigPanel` (the fixed side panel) is removed from `PipelineEditorPage`

### Canvas Layout (#51)

- `.sv-pipeline-editor__workspace` → `flex: 1`, no fixed right panel
- ReactFlow container fills 100% available width
- Add `fitView` on window resize via ResizeObserver or ReactFlow's built-in
  `onResize` callback

### CSS

```css
.sv-pipeline-node--expanded {
  min-width: 320px;
  z-index: 10;
}
```

---

## 2. Grid-Snap + Auto-Layout + Undo/Redo (#52)

### Grid-Snap

ReactFlow built-in props — no custom code required:

```tsx
<ReactFlow snapToGrid={true} snapGrid={[20, 20]} />
```

### Auto-Layout (Dagre)

- **Dependency:** `@dagrejs/dagre`
- **UI:** "Auto-Anordnen" button in PipelineToolbar
- **Algorithm:** Dagre hierarchical layout, `rankdir: 'LR'` (left-to-right)
- **Spacing:** `nodesep: 80` (vertical gap), `ranksep: 280` (horizontal gap)
- **Animation:** Nodes animate to new positions via React state transition
- **New file:** `packages/app/src/renderer/pipeline/auto-layout.ts`
  — pure function: `(nodes, edges) → repositioned nodes`

### Undo/Redo

- **Hook:** `useUndoRedo` — maintains a history stack of `{ nodes, edges }`
  snapshots (max 50 entries)
- **Keyboard:** Ctrl+Z (undo), Ctrl+Shift+Z (redo)
- **Toolbar:** Two buttons (↶ ↷), disabled when stack empty
- **Trigger points:** `handleAddNode`, `onConnect`, `onNodesChange` (position
  changes), `handleDeleteNodeConfirm`, auto-layout
- **Debounce:** Node position changes are debounced (300ms) to avoid flooding
  the stack during drag

### i18n Keys

```json
"autoLayout": "Auto-Anordnen" / "Auto Layout"
"undo": "Rückgängig" / "Undo"
"redo": "Wiederholen" / "Redo"
```

---

## 3. Context-Aware Trigger List (#53)

### Trigger–Action Compatibility Map

| Action Type        | Valid File-Watcher Events             | Reasoning                                     |
| ------------------ | ------------------------------------- | --------------------------------------------- |
| `copy-action`      | `on-create`, `on-change`              | Copy new + changed files                      |
| `move-action`      | `on-create`                           | Only move new files (changed = already moved) |
| `delete-action`    | `on-delete`                           | Mirror deletions from source to target        |
| `delete-condition` | `on-delete`                           | Conditional deletion mirroring                |
| `pack-action`      | `on-create`, `on-change`              | Archive new/changed files                     |
| `encrypt`          | `on-create`, `on-change`              | Encrypt new/changed files                     |
| `version-backup`   | `on-change`                           | Version on change only                        |
| `filter`           | `on-create`, `on-change`, `on-delete` | Filtering is always valid                     |
| `compare-action`   | `on-create`, `on-change`              | Compare new/changed files                     |
| `wait-action`      | `on-create`, `on-change`, `on-delete` | Waiting is always valid                       |
| `email-action`     | `on-create`, `on-change`, `on-delete` | Notification is always valid                  |

### Storage

Map stored in `node-registry.ts` as `VALID_TRIGGER_EVENTS`.

### UI Behavior

- `manual` and `schedule` triggers are always available (not file-event dependent)
- `file-watcher` trigger is always available, but the sub-events shown in the
  TriggerEditor and Edge-Condition-Selector are filtered by the action types
  present in the pipeline
- If the pipeline has multiple action types, the union of their valid events is
  shown

---

## 4. Files Affected

| File                                            | Change                                      |
| ----------------------------------------------- | ------------------------------------------- |
| `pipeline/components/PipelineNode.tsx`          | Expanded state, inline config rendering     |
| `pipeline/components/NodeConfigPanel.tsx`       | Extract fields into `NodeConfigFields`      |
| New: `pipeline/components/NodeConfigFields.tsx` | Reusable config field component             |
| `pages/PipelineEditorPage.tsx`                  | Remove side panel, add undo/redo, grid snap |
| `pipeline/components/PipelineToolbar.tsx`       | Auto-layout + undo/redo buttons             |
| New: `pipeline/auto-layout.ts`                  | Dagre layout function                       |
| New: `hooks/useUndoRedo.ts`                     | History stack hook                          |
| `pipeline/node-registry.ts`                     | Add `VALID_TRIGGER_EVENTS` map              |
| `pipeline/components/TriggerEditor.tsx`         | Filter events by action context             |
| `i18n/locales/de.json` + `en.json`              | New keys                                    |
| `styles/components.css`                         | Expanded node styles, toolbar button styles |

---

## 5. Non-Goals

- No changes to the compiler or workflow executor
- No new node types
- No changes to existing saved pipelines (backward compatible)
- No drag-and-drop reordering of nodes (existing ReactFlow behavior preserved)
