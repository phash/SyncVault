// ---------------------------------------------------------------------------
// SyncVault E2E — shared navigation helpers
// ---------------------------------------------------------------------------

import type { Page } from '@playwright/test';

/**
 * Open the node-based Pipeline-Editor for a NEW job.
 *
 * Since v0.8.0 the "+ Neuer Job" button opens the sentence-style
 * SimpleJobBuilder by default; the node/pipeline editor is the opt-in
 * "advanced" path, reached from the builder's blank *custom* template via
 * the advanced-editor link (see `16-simple-job-builder.spec.ts`). The older
 * specs (01–04) drive the pipeline editor directly, so the multi-step entry
 * navigation lives here in one place instead of being copy-pasted per test.
 *
 * Precondition: the Jobs page (`page-jobs`) is visible.
 * Postcondition: the `pipeline-editor` is mounted and visible.
 *
 * The advanced link only prompts a confirm dialog when the builder form is
 * dirty; this helper switches before touching any field, so no dialog fires.
 */
export async function openPipelineEditorForNewJob(page: Page): Promise<void> {
  await page.getByTestId('jobs-new-btn').waitFor({ timeout: 15_000 });
  await page.getByTestId('jobs-new-btn').click();

  // SimpleJobBuilder opens first → pick the blank "custom" template, then
  // follow the advanced-editor link to the node editor.
  await page.getByTestId('simple-template-picker').waitFor({ timeout: 15_000 });
  await page.getByTestId('simple-template-custom').click();
  await page.getByTestId('simple-advanced-link').waitFor({ timeout: 15_000 });
  await page.getByTestId('simple-advanced-link').click();

  await page.getByTestId('pipeline-editor').waitFor({ timeout: 15_000 });
}
