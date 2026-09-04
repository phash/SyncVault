// ---------------------------------------------------------------------------
// SyncVault — BackupHistoryList tests
// ---------------------------------------------------------------------------
// The backup history list answers "which backups do I have, and which one
// goes next?" from the `backup_artifacts` ledger — see the component's own
// header comment for why this exists at all (workflow runs write no `runs`
// row). These tests cover: newest-first ordering, the `exists: false`
// "gone" marker, the retention preview (`keepCount`), and the empty state.
// `useTranslation` falls back to the global i18next singleton initialised
// by `test-setup.ts` (see `JobCard.spec.tsx` for the same pattern), so no
// `I18nextProvider` wrapper is needed here.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { BackupHistoryList } from './BackupHistoryList.js';

const rows = [
  {
    id: 'c',
    path: 'd:\\s\\sich_20260905.7z',
    kind: 'archive',
    size: 3000,
    createdAt: 300,
    exists: true,
  },
  {
    id: 'b',
    path: 'd:\\s\\sich_20260904.7z',
    kind: 'archive',
    size: 2000,
    createdAt: 200,
    exists: true,
  },
  {
    id: 'a',
    path: 'd:\\s\\sich_20260903.7z',
    kind: 'archive',
    size: 1000,
    createdAt: 100,
    exists: false,
  },
];

function mockApi(data: unknown[] = rows) {
  return { listBackups: vi.fn().mockResolvedValue(data) };
}

describe('BackupHistoryList', () => {
  it('lists the backups newest first', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={2} api={mockApi()} />);
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(4)); // header + 3
    expect(screen.getAllByRole('row')[1]).toHaveTextContent('sich_20260905.7z');
  });

  it('marks a backup that is no longer on disk', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={2} api={mockApi()} />);
    await screen.findByText(/sich_20260903\.7z/);
    expect(screen.getByTestId('row-a')).toHaveTextContent(/nicht mehr vorhanden/i);
  });

  it('marks the entries the next run will prune', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={2} api={mockApi()} />);
    await screen.findByTestId('row-a');
    expect(screen.getByTestId('row-a')).toHaveTextContent(/beim nächsten Lauf entfernt/i);
    expect(screen.getByTestId('row-c')).not.toHaveTextContent(/beim nächsten Lauf entfernt/i);
  });

  it('marks nothing for pruning when keepCount is 0', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={0} api={mockApi()} />);
    await screen.findByTestId('row-a');
    expect(screen.queryByText(/beim nächsten Lauf entfernt/i)).not.toBeInTheDocument();
  });

  it('shows an empty state before the first run', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={3} api={mockApi([])} />);
    expect(await screen.findByText(/noch keine Sicherung/i)).toBeInTheDocument();
  });
});
