# Pipeline UX Overhaul — Design Document

**Goal:** Make the pipeline editor smarter and less overwhelming by hiding niche
triggers/actions behind settings toggles and providing context-aware node
suggestions based on the previous node type and user usage patterns.

## 1. Settings-Toggle for Advanced Triggers & Actions

### Triggers

New setting: **"Erweiterte Trigger anzeigen"** (default: off)

| Always visible | Behind toggle |
| -------------- | ------------- |
| manual         | file-added    |
| schedule       | file-deleted  |
| file-watcher   | drive-connect |
|                | system-start  |

### Actions

New setting: **"Erweiterte Aktionen anzeigen"** (default: off)

| Always visible | Behind toggle           |
| -------------- | ----------------------- |
| filter         | wait-action             |
| encrypt        | compare-action          |
| copy-action    | delete-condition-action |
| move-action    |                         |
| delete-action  |                         |
| pack-action    |                         |
| version-backup |                         |
| email-action   |                         |

### Storage

Settings stored in `localStorage` under `syncvault.settings.showAdvancedTriggers`
and `syncvault.settings.showAdvancedActions` (boolean). Consumed by
`TriggerEditor` and `SuggestionPopup` via a shared `usePipelineSettings()` hook.

### UI Location

Settings page → new "Pipeline" tab section with two toggle switches.

---

## 2. Context-Aware Node Suggestions (3-Tier System)

### Tier 1 — Static Relevance Map

Each node type gets a `suggestedNext` list ranking the most logical follow-up
nodes by relevance score (1.0 = perfect fit, 0.1 = technically valid but rare):

```
local-source    → filter(1.0), copy(0.8), move(0.6), encrypt(0.5), local-dest(0.4)
ftp-source      → filter(1.0), copy(0.8), local-dest(0.6), encrypt(0.5)
sftp-source     → filter(1.0), copy(0.8), local-dest(0.6), encrypt(0.5)
filter          → copy(1.0), move(0.8), encrypt(0.7), pack(0.6), local-dest(0.5)
encrypt         → copy(0.9), local-dest(0.8), ftp-dest(0.6), sftp-dest(0.6)
copy-action     → local-dest(1.0), ftp-dest(0.8), sftp-dest(0.8), email(0.4)
move-action     → local-dest(1.0), ftp-dest(0.8), sftp-dest(0.8)
pack-action     → copy(0.9), local-dest(0.8), ftp-dest(0.6), encrypt(0.5)
version-backup  → copy(0.9), local-dest(0.8), email(0.4)
compare-action  → copy(0.9), move(0.7), delete-action(0.5)
email-action    → local-dest(0.5), ftp-dest(0.4)
wait-action     → copy(0.8), move(0.7), email(0.5)
delete-action         → (terminal)
delete-condition-action → (terminal)
```

### Tier 2 — Usage Frequency Tracking

- Every manual edge creation increments a counter:
  `syncvault.nodeFreq.{fromType}.{toType}` in localStorage
- Frequency bonus: `min(freqCount / 10, 0.5)` (caps at 0.5 bonus)
- Combined score: `staticScore + frequencyBonus`

### Tier 3 — UI: "Recommended" + "More" Sections

In SuggestionPopup:

1. **"Empfohlen" section** (always expanded): Top 3–4 nodes by combined score
2. **"Weitere" section** (collapsed by default): All other valid nodes
3. Nodes behind the Advanced toggle are hidden entirely when the setting is off
4. Terminal nodes (delete-action, delete-condition-action) never appear in
   suggestions after themselves

---

## 3. Files Affected

| File                          | Change                                         |
| ----------------------------- | ---------------------------------------------- |
| `node-registry.ts`            | Add `suggestedNext` map, `advancedAction` flag |
| `SuggestionPopup.tsx`         | Tier 1–3 logic, "Empfohlen"/"Weitere" sections |
| `TriggerEditor.tsx`           | Filter triggers by settings toggle             |
| `SettingsPage.tsx`            | New "Pipeline" section with 2 toggles          |
| `de.json` / `en.json`         | i18n keys for new settings + section labels    |
| New: `usePipelineSettings.ts` | Hook reading localStorage settings             |
| New: `useNodeFrequency.ts`    | Hook for tracking + querying edge frequency    |
| `components.css`              | Styles for recommended/more sections           |

---

## 4. Non-Goals

- No removal of any node type from the codebase (only hiding in UI)
- No changes to the compiler or workflow executor
- No changes to existing pipelines/jobs (backward compatible)
