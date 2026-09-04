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

// Fix round 1 (FOLD IN): all three rows still exist on disk, but the third
// (index 2) sits past `keepCount=2` — the "will be pruned" case where a real
// FILE gets deleted on the next run, as opposed to `rows` above where the
// pruned row ('a') is also missing (only a stale LEDGER ENTRY gets dropped).
const rowsPresentOverflow = [
  {
    id: 'p1',
    path: 'd:\\s\\sich_20260905.7z',
    kind: 'archive',
    size: 3000,
    createdAt: 300,
    exists: true,
  },
  {
    id: 'p2',
    path: 'd:\\s\\sich_20260904.7z',
    kind: 'archive',
    size: 2000,
    createdAt: 200,
    exists: true,
  },
  {
    id: 'p3',
    path: 'd:\\s\\sich_20260903.7z',
    kind: 'archive',
    size: 1000,
    createdAt: 100,
    exists: true,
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

  // Fix round 1 (FOLD IN): "will be pruned" must read differently depending
  // on whether there is still a FILE to delete. Retention's `skip-missing`
  // branch only ever calls `deleteById` for an artifact that's already
  // gone — it never touches the filesystem for that row. So a row that is
  // BOTH missing and due for pruning must say the LEDGER ENTRY will be
  // cleaned up, never that a file will be deleted (there is none left).
  it('a missing backup due for pruning gets entry-cleanup wording, not file-deletion wording', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={2} api={mockApi()} />);
    const row = await screen.findByTestId('row-a'); // missing, index 2, keepCount 2
    expect(row).toHaveTextContent(/Eintrag wird beim nächsten Lauf entfernt/i);
    expect(row).not.toHaveTextContent(/Datei wird beim nächsten Lauf gelöscht/i);
  });

  // The mirror case: a backup that is STILL ON DISK but past `keepCount`
  // will have its actual file deleted on the next run — that must read as
  // a file deletion, never as "just" a ledger cleanup.
  it('a present backup due for pruning gets file-deletion wording, not entry-cleanup wording', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={2} api={mockApi(rowsPresentOverflow)} />);
    const row = await screen.findByTestId('row-p3'); // present, index 2, keepCount 2
    expect(row).toHaveTextContent(/Datei wird beim nächsten Lauf gelöscht/i);
    expect(row).not.toHaveTextContent(/Eintrag wird beim nächsten Lauf entfernt/i);
    expect(row).not.toHaveTextContent(/nicht mehr vorhanden/i);
  });

  it('marks nothing for pruning when keepCount is 0', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={0} api={mockApi()} />);
    await screen.findByTestId('row-a');
    expect(screen.queryByText(/beim nächsten Lauf entfernt/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/beim nächsten Lauf gelöscht/i)).not.toBeInTheDocument();
  });

  it('shows an empty state before the first run', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={3} api={mockApi([])} />);
    expect(await screen.findByText(/noch keine Sicherung/i)).toBeInTheDocument();
  });

  // Fix round 1 (IMPORTANT 3): the whole reason this list exists is that a
  // failed run leaves no trace anywhere — including here. That limitation
  // must be visible text near the list, in every state, not something only
  // documented in a source comment.
  it('always shows a persistent note that a failed run leaves no entry here', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={2} api={mockApi()} />);
    await screen.findByTestId('row-a');
    expect(screen.getByTestId('backup-history-limitation')).toHaveTextContent(
      /fehlgeschlagener Lauf/i,
    );
  });

  it('shows the persistent note in the empty state too, not only once backups exist', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={3} api={mockApi([])} />);
    await screen.findByTestId('backup-history-empty');
    expect(screen.getByTestId('backup-history-limitation')).toHaveTextContent(
      /fehlgeschlagener Lauf/i,
    );
  });
});
