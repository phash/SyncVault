#!/usr/bin/env node
// ---------------------------------------------------------------------------
// SyncVault — bundle-size guard (Welle D Block 3.1)
// ---------------------------------------------------------------------------
// Reads the Vite renderer build output from packages/app/dist/renderer/ and
// checks that the gzipped size of each bundled chunk stays within the
// budget defined below. Fails with exit code 1 if any budget is exceeded
// so the CI can block the merge on a size regression.
//
// Usage (after `npm run build --workspace=@syncvault/app`):
//
//   node scripts/check-bundle-size.mjs
//
// Or via `npm run check:bundle-size` once the script is wired up in the
// root package.json.
//
// The budgets are absolute (KB gzip), not percentages — a percentage
// threshold lets slow regressions accumulate. Absolute limits force the
// author of a size regression to either trim their change or explicitly
// bump the budget with a justification in the commit message.
//
// To bump a budget: edit BUDGETS below and add a note to the commit message.
// Anyone removing a budget row must explain why.
//
// Every row is required: a budget that matches no asset is a violation, not
// a yellow MISSING (review 2026-11-12 #143). When the vendor-chunk config in
// vite.config.ts stops applying, react / i18n / xyflow fold into other chunks
// and this is where it shows. `sample` is a filename the row must match.
// ---------------------------------------------------------------------------

import { readFileSync, statSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const ASSETS_DIR = join(REPO_ROOT, 'packages/app/dist/renderer/assets');

// ---------------------------------------------------------------------------
// Budgets — gzipped bytes, per logical chunk (not per hash).
// ---------------------------------------------------------------------------
// Baseline values recorded 2026-04-10 after v0.2.0 audit work.
// Format:  [regex matching the hashed chunk filename] → max KB gzip
//
// The regex matches against the filename AFTER the Vite hash suffix is
// stripped by normaliseFilename() so a rebuild that produces a different
// hash does not invalidate the mapping.
// ---------------------------------------------------------------------------

export const BUDGETS = [
  // Main entry bundle — everything that loads on first paint
  // v0.8.0: 115 -> 116 — the SimpleJobBuilder page added ~0.83 KB gzip to the
  // main entry (115.83 KB). Eagerly bundled with the rest of the renderer;
  // a future React.lazy split could reclaim it.
  // v0.8.1: the four non-default locales moved out of this chunk into their
  // own lazy chunks (see the `locale (xx)` rows below), taking it from
  // 135.38 -> 87.27 KB gzip. The budget deliberately stays at 116: the
  // headroom is for feature code, not for locale data.
  // v0.10.9: 116 -> 120 — review 2026-11-12: the start and recovery paths
  // must work before any page chunk loads, so they sit in the entry: the
  // React error boundary, the slow-start notice, the start-failure screen
  // with its texts in all five languages, the remembered language/theme,
  // and German locale growth (1088 -> 1177 keys, same review). 118.86 KB.
  // 120 -> 122 — the same review's later fixes: German texts for the
  // portable build, mapped drives, failed pairings and the Photo-Sync
  // progress (1177 -> 1202 keys), all in the entry with the German locale.
  // 120.78 KB.
  // 122 -> 125 — the same review's run-display fixes (ux-runs): status words
  // on every Dashboard row, the clickable stat cards, the Verlauf deep link,
  // duration column and Excel-readable CSV, the run log's problem filter and
  // the job card's run counts and paused-run confirmations, plus their German
  // texts (1202 -> 1218 keys). All of it is on pages that are in the entry.
  // 123.97 KB.
  // 125 -> 128 — the same review's job-builder fixes (ux-builder-pipeline):
  // the save questions before a mirror or a Sicherung-to-job switch, error
  // focus and field descriptions, the multi-day / even-interval schedule
  // picker, the keep-span and 7-Zip hints, the Sicherung list on the job
  // card, plus their German texts (1218 -> 1251 keys). All on pages in the
  // entry. 127.06 KB.
  // 128 -> 132 — the same review's settings, undo and help fixes
  // (ux-settings-undo-ai): the e-mail relay and From fields, the restored-
  // password warning, the start-at-sign-in question, export/restore by
  // folder, the unsaved-settings guard, the Undo search, job column and
  // restore questions, the Help sections for Undo/Updates/service, plus
  // their German texts (1251 -> 1309 keys). All on pages in the entry.
  // 131.59 KB.
  // 132 -> 133 — the same review's a11y/i18n fixes: singular forms for
  // every counted German text (_one/_other), the titlebar's maximized
  // state, one term each for Freigabe/Sicherung/Abgleichen, and the
  // locale-aware size formatter (1309 -> 1324 keys). 132.04 KB.
  // 133 -> 97 — review 2026-11-12 #124: every page but Dashboard and Jobs is
  // a lazy chunk now (rows below), prefetched once the app is idle. 94.02 KB.
  // Shared code the entry imports statically (useServiceApi, useWebSocket …)
  // may sit in its own small chunk; it still loads at start.
  // 97 -> 104 — review 2026-11-12 (3) fixes. Compared module by module with
  // a source-mapped build of b7669b93 (94.02 KB): no library and no page was
  // newly pulled into the entry. About 3.5 KB is the German locale (1341 -> 1365
  // keys, inlined here for the first paint), the rest is spread over the
  // Dashboard/Jobs code that is in the entry by design (backup history list,
  // run log lines, job card, pairing notice, lazy-chunk retry). 101.69 KB.
  // Known trim for later: cron-parser pulls luxon (~22 KB gzip) into the
  // entry for the Dashboard's next-run list and the Jobs sort.
  // 104 -> 106 — WP10 10c: the folder notice offers "Freigabe einrichten"
  // (the network-share form in a dialog) and the German share texts are
  // inlined for the first paint. 104.33 KB on testbox; the same file gzips
  // to 105.18 KB on the dev host (other zlib), hence the extra headroom.
  // Lazy-loading the form made the entry bigger, not smaller.
  // 106 -> 108 — review 2026-12-22: four German error-report texts and longer
  // NAS notices in the inlined locale. No new import in the entry. 106.08 KB
  // on testbox, plus the same headroom for the dev host's zlib.
  { name: 'index (main entry)', pattern: /^index\.js$/, sample: 'index.js', maxKbGzip: 108 },

  // Lazy page chunks (#124). Measured + ~2 KB headroom each.
  {
    name: 'settings page',
    pattern: /^SettingsPage\.js$/,
    sample: 'SettingsPage.js',
    // 13 -> 13.5: WP8 "Als Windows-Dienst einrichten" section (13.05 KB).
    maxKbGzip: 13.5,
  },
  {
    name: 'job builder page',
    pattern: /^SimpleJobBuilderPage\.js$/,
    sample: 'SimpleJobBuilderPage.js',
    maxKbGzip: 8,
  },
  { name: 'logs page', pattern: /^LogsPage\.js$/, sample: 'LogsPage.js', maxKbGzip: 6 },
  { name: 'undo page', pattern: /^UndoPage\.js$/, sample: 'UndoPage.js', maxKbGzip: 6 },
  {
    name: 'photo sync page',
    pattern: /^PhotoSyncPage\.js$/,
    sample: 'PhotoSyncPage.js',
    maxKbGzip: 5,
  },
  { name: 'update page', pattern: /^UpdatePage\.js$/, sample: 'UpdatePage.js', maxKbGzip: 5 },
  {
    name: 'compare view page',
    pattern: /^CompareViewPage\.js$/,
    sample: 'CompareViewPage.js',
    maxKbGzip: 5,
  },
  { name: 'help page', pattern: /^HelpPage\.js$/, sample: 'HelpPage.js', maxKbGzip: 4 },

  // Lazy locale chunks — one per non-default language, loaded only when the
  // user actually selects that language. German is NOT here: it is bundled
  // into the main entry so the first paint is translated (i18n/index.ts).
  // ~13 KB each at 933 keys; the budget leaves room for roughly 15% key
  // growth before someone has to look at it.
  // v0.10.1: 16 -> 20. Looked at: 1010 keys, and the growth is user-facing
  // explanations the service-mode and data-safety reviews required (pairing,
  // "Dienst härten", refused overlapping folders, withheld deletions) —
  // fr/es/it run 15-18 KB. Only the selected language is ever loaded, and
  // the chunk is not on the first-paint path.
  // v0.10.9: 20 -> 23. 1177 keys: run-state, folder-access and start-failure
  // explanations from review 2026-11-12. fr 21.94 KB, es 21.18, it 20.96.
  // 23 -> 24. 1218 keys: the same review's run-display texts (delete and
  // paused-run confirmations, filtered Verlauf, run log filter). fr 23.21 KB,
  // es 22.41, it 22.17, en 20.54.
  // 24 -> 25. 1251 keys: the same review's job-builder and pipeline-editor
  // texts (save questions, schedule hints, screen-reader texts of the
  // canvas). fr 24.20 KB, es 23.33, it 23.09, en 21.44.
  // 25 -> 27. 1309 keys: the same review's settings, undo, help and AI
  // assistant texts (relay without login, restore questions, service-mode
  // help). fr 26.31 KB, es 25.32, it 24.97, en 23.22.
  // 27 -> 28. 1341 keys: the read-only compare preview (#0/#65/#10) — one
  // label per action and side, held-back deletions, unread paths, and one
  // error text per refusal instead of "Dienst nicht erreichbar".
  // fr 27.00 KB, es 26.00, it 25.64, en 23.88.
  // 28 -> 32. 1365 keys (fr/it/es 1386 with the CLDR `_many` plural forms
  // i18next needs there): review 2026-11-12 (3) texts — folder check before
  // a save, service hardening problems, harden-before-pairing, mail TLS
  // errors, pipeline validation, the mirror question. Checked for dead
  // keys: none of the added ones is unused. fr 30.64 KB, es 29.30,
  // it 29.13, en 26.89.
  // 32 -> 34. WP10 10c: the Netzwerkfreigaben section (~60 keys: form,
  // test results, refusals, run reasons). fr 32.77 KB.
  { name: 'locale (en)', pattern: /^en\.js$/, sample: 'en.js', maxKbGzip: 34 },
  { name: 'locale (it)', pattern: /^it\.js$/, sample: 'it.js', maxKbGzip: 34 },
  { name: 'locale (fr)', pattern: /^fr\.js$/, sample: 'fr.js', maxKbGzip: 34 },
  { name: 'locale (es)', pattern: /^es\.js$/, sample: 'es.js', maxKbGzip: 34 },

  // React runtime — separate chunk via codeSplitting (vite.config.ts)
  { name: 'react runtime', pattern: /^react\.js$/, sample: 'react.js', maxKbGzip: 65 },

  // i18n runtime (i18next + react-i18next, no locale data — that's in index)
  { name: 'i18n runtime', pattern: /^i18n\.js$/, sample: 'i18n.js', maxKbGzip: 22 },

  // Pipeline editor — lazy-loaded chunk
  {
    name: 'pipeline editor',
    pattern: /^PipelineEditorPage\.js$/,
    sample: 'PipelineEditorPage.js',
    maxKbGzip: 20,
  },

  // xyflow — react flow graph library, lazy-loaded with the pipeline editor
  { name: 'xyflow', pattern: /^xyflow\.js$/, sample: 'xyflow.js', maxKbGzip: 80 },

  // AI job chat panel — lazy-loaded premium feature
  {
    name: 'AI chat panel',
    pattern: /^AiJobChatPanel\.js$/,
    sample: 'AiJobChatPanel.js',
    maxKbGzip: 4,
  },

  // Main CSS bundle — all Tailwind + component styles
  { name: 'main CSS', pattern: /^index\.css$/, sample: 'index.css', maxKbGzip: 20 },

  // Pipeline editor CSS — xyflow theme + pipeline-specific styles
  // The xyflow theme lands in the xyflow chunk's CSS; the old
  // PipelineEditorPage.css row had matched nothing since the vendor split
  // (review 2026-11-12 #143). 2.51 KB.
  { name: 'pipeline CSS', pattern: /^xyflow\.css$/, sample: 'xyflow.css', maxKbGzip: 4 },
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Strip Vite's content hash suffix: `index-BFPk6YIW.js` → `index.js`. */
function normaliseFilename(f) {
  return f.replace(/-[A-Za-z0-9_-]{6,}\./, '.');
}

function kb(bytes) {
  return (bytes / 1024).toFixed(2);
}

function readAssetSizes() {
  let files;
  try {
    files = readdirSync(ASSETS_DIR);
  } catch (err) {
    console.error(
      `\x1b[31mERROR\x1b[0m Could not read ${ASSETS_DIR}. ` +
        `Did you run 'npm run build --workspace=@syncvault/app' first?`,
    );
    console.error('  Underlying error:', err.message);
    process.exit(2);
  }

  const out = [];
  for (const file of files) {
    const full = join(ASSETS_DIR, file);
    const stat = statSync(full);
    if (!stat.isFile()) continue;
    const rawBytes = readFileSync(full);
    const gzipBytes = gzipSync(rawBytes).length;
    out.push({
      file,
      normalised: normaliseFilename(file),
      rawBytes: stat.size,
      gzipBytes,
    });
  }
  return out;
}

/**
 * Checks `assets` ({file, normalised, rawBytes, gzipBytes}) against `budgets`.
 * Returns one row per budget (`hit` undefined when nothing matched), the
 * assets no budget matched, and the violations: `over` or `missing`.
 */
export function evaluateBudgets(assets, budgets) {
  const rows = [];
  const violations = [];
  const matched = new Set();
  for (const budget of budgets) {
    const hit = assets.find((a) => budget.pattern.test(a.normalised));
    rows.push({ budget, hit });
    if (!hit) {
      violations.push({ budget, kind: 'missing' });
      continue;
    }
    matched.add(hit.file);
    const gzipKb = hit.gzipBytes / 1024;
    if (gzipKb > budget.maxKbGzip) {
      violations.push({
        budget,
        kind: 'over',
        actual: hit,
        overByKb: (gzipKb - budget.maxKbGzip).toFixed(2),
      });
    }
  }
  return { rows, violations, unmatched: assets.filter((a) => !matched.has(a.file)) };
}

function main() {
  const assets = readAssetSizes();

  if (assets.length === 0) {
    console.error(`\x1b[31mERROR\x1b[0m No assets found in ${ASSETS_DIR}.`);
    process.exit(2);
  }

  console.log('');
  console.log('\x1b[1mSyncVault bundle-size report\x1b[0m');
  console.log(`  Assets dir: ${ASSETS_DIR}`);
  console.log(`  Total assets: ${assets.length}`);
  console.log('');

  console.log(
    `  \x1b[2m${'Budget'.padEnd(24)} ${'File'.padEnd(32)} ${'raw KB'.padStart(10)} ${'gzip KB'.padStart(10)} ${'limit KB'.padStart(10)}  status\x1b[0m`,
  );
  console.log(`  \x1b[2m${'─'.repeat(100)}\x1b[0m`);

  const { rows, violations, unmatched } = evaluateBudgets(assets, BUDGETS);
  for (const { budget, hit } of rows) {
    if (!hit) {
      console.log(
        `  ${budget.name.padEnd(24)} ${'(not found)'.padEnd(32)} ${'-'.padStart(10)} ${'-'.padStart(10)} ${String(budget.maxKbGzip).padStart(10)}  \x1b[31mMISSING\x1b[0m`,
      );
      continue;
    }
    const over = hit.gzipBytes / 1024 > budget.maxKbGzip;
    const statusColor = over ? '\x1b[31m' : '\x1b[32m';
    const statusText = over ? 'OVER BUDGET' : 'ok';
    console.log(
      `  ${budget.name.padEnd(24)} ${hit.file.padEnd(32)} ${kb(hit.rawBytes).padStart(10)} ${kb(hit.gzipBytes).padStart(10)} ${String(budget.maxKbGzip).padStart(10)}  ${statusColor}${statusText}\x1b[0m`,
    );
  }

  if (unmatched.length > 0) {
    console.log('');
    console.log(
      `  \x1b[2m${'Unbudgeted asset'.padEnd(24)} ${'File'.padEnd(32)} ${'raw KB'.padStart(10)} ${'gzip KB'.padStart(10)}\x1b[0m`,
    );
    console.log(`  \x1b[2m${'─'.repeat(100)}\x1b[0m`);
    for (const u of unmatched) {
      console.log(
        `  ${'(unbudgeted)'.padEnd(24)} ${u.file.padEnd(32)} ${kb(u.rawBytes).padStart(10)} ${kb(u.gzipBytes).padStart(10)}`,
      );
    }
    console.log(
      `  \x1b[2mConsider adding a budget row for each of the above if they should be guarded.\x1b[0m`,
    );
  }

  const totalRaw = assets.reduce((sum, a) => sum + a.rawBytes, 0);
  const totalGzip = assets.reduce((sum, a) => sum + a.gzipBytes, 0);
  console.log('');
  console.log(`  Total: \x1b[1m${kb(totalRaw)} KB raw / ${kb(totalGzip)} KB gzip\x1b[0m`);
  console.log('');

  if (violations.length > 0) {
    console.error(`\x1b[31m${violations.length} bundle-size budget violation(s):\x1b[0m`);
    for (const v of violations) {
      if (v.kind === 'missing') {
        console.error(
          `  • ${v.budget.name}: no asset matches ${v.budget.pattern} — check the codeSplitting groups in packages/app/vite.config.ts`,
        );
      } else {
        console.error(
          `  • ${v.budget.name} (${v.actual.file}): ${kb(v.actual.gzipBytes)} KB gzip > ${v.budget.maxKbGzip} KB budget (+${v.overByKb} KB)`,
        );
      }
    }
    console.error('');
    console.error('  Either trim the change that caused the regression or bump the budget in');
    console.error('  scripts/check-bundle-size.mjs with a justification in the commit message.');
    console.error('');
    process.exit(1);
  }

  console.log('\x1b[32mAll bundle-size budgets passed.\x1b[0m');
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
