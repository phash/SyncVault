// ---------------------------------------------------------------------------
// SyncVault — the card says when old Sicherungen are never deleted
// ---------------------------------------------------------------------------
// Field feedback 2026-12 (WP6): a daily dated run folder without retention
// filled a NAS within a week. The card warns, and its fix button asks before
// it hands the workflow with a retention back to the page — nothing changes
// without the user's confirmation.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Workflow, WorkflowStep } from '@syncvault/core';
import { JobCard } from './JobCard.js';
import type { DisplayJob } from './JobCard.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: unknown) =>
      typeof o === 'object' && o !== null && 'count' in o ? `${k}:${String(o.count)}` : k,
  }),
}));

const noop = (): void => {};
const job: DisplayJob = {
  id: 'wf',
  name: 't2backup',
  description: '',
  type: 'workflow',
  enabled: true,
};
const s = (
  id: string,
  type: WorkflowStep['type'],
  config: Record<string, unknown>,
): WorkflowStep => ({
  id,
  type,
  config,
  retryCount: 0,
  retryDelayMs: 0,
});

function wf(steps: WorkflowStep[]): Workflow {
  return {
    id: 'wf',
    name: 't2backup',
    description: '',
    enabled: true,
    steps,
    edges: [{ id: 'e1', from: 'src', to: 'bk', condition: 'always' }],
    triggers: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

const unbounded = wf([
  s('src', 'source', { path: 'D:\\praxisdaten' }),
  s('bk', 'backup', {
    destDir: 'M:\\vaultBackup',
    nameTemplate: '%YYYY-%MM-%DD_t2backup',
    packed: false,
  }),
]);

function renderCard(workflow: Workflow, onLimitBackups = vi.fn()) {
  render(
    <JobCard
      job={job}
      workflow={workflow}
      onStart={noop}
      onEdit={noop}
      onDelete={noop}
      onLimitBackups={onLimitBackups}
    />,
  );
  return onLimitBackups;
}

describe('JobCard — unbounded Sicherung (field feedback 2026-12)', () => {
  it('warns when no retention limits the backups', () => {
    renderCard(unbounded);
    expect(screen.getByTestId('job-unbounded-backup-wf').textContent).toContain(
      'retention.unboundedWarning',
    );
  });

  it('does not warn when a retention keeps a limited number', () => {
    renderCard(
      wf([...unbounded.steps, s('ret', 'retention', { destDir: 'M:\\vaultBackup', keepCount: 3 })]),
    );
    expect(screen.queryByTestId('job-unbounded-backup-wf')).toBeNull();
  });

  it('asks before the fix and then hands over the workflow with a retention', () => {
    const onLimit = renderCard(unbounded);
    fireEvent.click(screen.getByTestId('job-limit-backups-wf'));
    // Nothing changes until confirmed.
    expect(onLimit).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog').textContent).toContain('retention.confirmMessage:3');
    fireEvent.click(screen.getByRole('button', { name: 'retention.confirmButton:3' }));
    expect(onLimit).toHaveBeenCalledTimes(1);
    const [id, patch] = onLimit.mock.calls[0] as [string, Pick<Workflow, 'steps' | 'edges'>];
    expect(id).toBe('wf');
    const added = patch.steps.find((x) => x.type === 'retention');
    expect(added).toMatchObject({
      type: 'retention',
      config: { destDir: 'M:\\vaultBackup', keepCount: 3 },
    });
    expect(typeof added?.retryCount).toBe('number');
    expect(patch.edges).toContainEqual(
      expect.objectContaining({ from: 'bk', to: added?.id, condition: 'on-success' }),
    );
  });

  it('cancelling the question changes nothing', () => {
    const onLimit = renderCard(unbounded);
    fireEvent.click(screen.getByTestId('job-limit-backups-wf'));
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(onLimit).not.toHaveBeenCalled();
  });
});
