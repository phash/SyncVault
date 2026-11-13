// ---------------------------------------------------------------------------
// SyncVault — BackupHistoryList tests
// ---------------------------------------------------------------------------
// The backup history list answers "which backups do I have, and which one
// goes next?" from the `backup_artifacts` ledger (whether a run FAILED is
// the run history's job since 0.10.4). These tests cover: newest-first
// ordering, the `exists: false` "gone" marker, the retention preview
// (`keepCount`), and the empty state.
// `useTranslation` falls back to the global i18next singleton initialised
// by `test-setup.ts` (see `JobCard.spec.tsx` for the same pattern), so no
// `I18nextProvider` wrapper is needed here.
// ---------------------------------------------------------------------------

import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { BackupHistoryList } from './BackupHistoryList.js';
import { ServiceApiError } from '../hooks/useServiceApi.js';
import de from '../i18n/locales/de.json';
import en from '../i18n/locales/en.json';
import es from '../i18n/locales/es.json';
import fr from '../i18n/locales/fr.json';
import itLocale from '../i18n/locales/it.json';
// Fix round 2: pin the date column to the SAME shared helper the component
// is supposed to call, rather than a hard-coded locale-dependent string —
// see `format.spec.ts`'s own tests for why (host locale/timezone vary
// across CI runners). Not re-implementing formatDate here.
import { formatDate } from '../utils/format.js';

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

// Fix round 2 (item 3): every fixture size above is 1000-3000 bytes, so
// both `formatBytes` (.toFixed(1) for GB+) and a duplicated `.toFixed(2)`
// implementation render the SAME KB-path string ("1000 B"-range never even
// reaches the GB branch) — round 1's own regression test could not have
// caught the exact bug it was written to guard against. A GB-sized value
// is required to exercise the branch where the two implementations diverge.
const rowsWithGbSize = [
  {
    id: 'gb1',
    path: 'd:\\s\\sich_20260906.7z',
    kind: 'archive',
    size: 5368709120, // 5 GiB exactly — formatBytes → "5,0 GB"
    createdAt: 300,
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

  // Fix round 2 (item 3): round 1's fix removed the local `formatSize`/
  // `toLocaleString()` duplicate in favour of the shared `formatBytes`/
  // `formatDate` helpers, but no fixture ever reached the GB branch or
  // asserted a date string — reintroducing a local `.toFixed(2)` GB
  // formatter (the exact bug that shipped) left every existing test green.
  // This test uses a GB-sized fixture and pins BOTH the byte precision and
  // the date format to the shared helpers' own output.
  it('renders size and date via the shared formatBytes/formatDate helpers', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={0} api={mockApi(rowsWithGbSize)} />);
    const row = await screen.findByTestId('row-gb1');
    // formatBytes rounds GB to ONE decimal place. A reintroduced local
    // `.toFixed(2)` formatter renders "5.00 GB" instead — a DIFFERENT
    // string, not a superset/substring of this one.
    expect(row).toHaveTextContent('5,0 GB');
    expect(row).not.toHaveTextContent('5.00 GB');
    // Pinned against the shared helper's own output, not a hard-coded
    // locale-dependent literal — still fails if the component stops
    // calling `formatDate` (e.g. reverts to `toLocaleString()`).
    expect(row).toHaveTextContent(formatDate(300));
  });

  // Review 2026-11-12 #98: the archive is there but its size differs from
  // the ledger — damaged or replaced. Its own state, icon + text, and never
  // the green "vorhanden".
  it('marks an archive whose size differs from the ledger', async () => {
    const data = [{ ...row('s', 300, true), sizeMismatch: true }, row('ok', 200, true)];
    render(<BackupHistoryList workflowId="wf1" keepCount={0} api={mockApi(data)} />);
    const state = await screen.findByTestId('state-size-mismatch-s');
    expect(state).toHaveTextContent(de.backupHistory.sizeMismatch);
    expect(state.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(screen.queryByTestId('state-present-s')).not.toBeInTheDocument();
    expect(screen.getByTestId('state-present-ok')).toBeInTheDocument();
    for (const locale of [en, es, fr, itLocale]) {
      expect(locale.backupHistory.sizeMismatch).toMatch(/\S/);
    }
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

  // Review 2026-11-12 #109: retention counts, it does not index. A backup
  // deleted by hand does not take one of the keepCount slots, so the
  // preview must not announce the deletion of a backup the run will keep.
  function row(id: string, createdAt: number, exists: boolean | null) {
    return { id, path: `d:\\s\\sich_${id}.7z`, kind: 'archive', size: 1000, createdAt, exists };
  }

  it('does not announce deletion for a present backup when newer ones are gone', async () => {
    const data = [
      row('b6', 600, true),
      row('b5', 500, false),
      row('b4', 400, false),
      row('b3', 300, true),
    ];
    render(<BackupHistoryList workflowId="wf1" keepCount={3} api={mockApi(data)} />);
    await screen.findByTestId('row-b3');
    expect(screen.getByTestId('state-present-b3')).toBeInTheDocument();
    expect(screen.queryByTestId('state-prune-file-b3')).not.toBeInTheDocument();
    for (const id of ['b5', 'b4']) {
      expect(screen.getByTestId(`state-missing-${id}`)).toBeInTheDocument();
      expect(screen.getByTestId(`state-prune-entry-${id}`)).toBeInTheDocument();
    }
  });

  it('still marks the present backup past the counted keep window', async () => {
    const data = [
      row('p1', 600, true),
      row('p2', 500, true),
      row('gone', 400, false),
      row('p3', 300, true),
      row('p4', 200, true),
    ];
    render(<BackupHistoryList workflowId="wf1" keepCount={3} api={mockApi(data)} />);
    await screen.findByTestId('row-p4');
    expect(screen.getByTestId('state-prune-file-p4')).toBeInTheDocument();
    expect(screen.getByTestId('state-present-p3')).toBeInTheDocument();
    expect(screen.queryByTestId('state-prune-file-p3')).not.toBeInTheDocument();
  });

  it('counts a row that could not be checked as a kept backup', async () => {
    const data = [
      row('u', 600, null),
      row('a', 500, true),
      row('b', 400, true),
      row('c', 300, true),
    ];
    render(<BackupHistoryList workflowId="wf1" keepCount={3} api={mockApi(data)} />);
    await screen.findByTestId('row-c');
    expect(screen.getByTestId('state-prune-file-c')).toBeInTheDocument();
    expect(screen.queryByTestId('state-prune-entry-u')).not.toBeInTheDocument();
    expect(screen.queryByTestId('state-prune-file-u')).not.toBeInTheDocument();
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

  // 0.10.4 §A.4: the note "a failed run leaves no entry here" existed because
  // a failed Sicherung was visible NOWHERE (fix round 1, IMPORTANT 3). The
  // run history shows it now, so the note — a warning about a gap that no
  // longer exists — is gone, in every state and every language.
  it('no longer carries the "failed runs are invisible" note', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={2} api={mockApi()} />);
    await screen.findByTestId('row-a');
    expect(screen.queryByTestId('backup-history-limitation')).not.toBeInTheDocument();
    expect(screen.queryByText(/fehlgeschlagener Lauf/i)).not.toBeInTheDocument();
  });

  it('dropped backupHistory.limitationNote from all five locales', () => {
    for (const locale of [de, en, es, fr, itLocale]) {
      expect(Object.keys(locale.backupHistory)).not.toContain('limitationNote');
    }
  });

  // ── W2-9: a failed fetch is not "no backups yet" ────────────────────────
  //
  // Both used to render the same reassuring empty state — "noch keine
  // Sicherung vorhanden — der erste Lauf legt eine an" — so a user whose
  // service was down, or whose destination was unreachable, was told the one
  // thing that is definitely not known to be true.
  it('distinguishes a failed load from "no backups yet"', async () => {
    const api = { listBackups: vi.fn().mockRejectedValue(new Error('service unavailable')) };
    render(<BackupHistoryList workflowId="wf1" keepCount={3} api={api} />);

    const error = await screen.findByTestId('error-state');
    expect(error).toHaveTextContent(/konnte nicht geladen werden/i);
    // The reassuring sentence must NOT be what a broken fetch shows.
    expect(screen.queryByTestId('backup-history-empty')).not.toBeInTheDocument();
    expect(screen.queryByText(/noch keine Sicherung/i)).not.toBeInTheDocument();
  });

  it('reloads when the failed load is retried', async () => {
    const api = {
      listBackups: vi
        .fn()
        .mockRejectedValueOnce(new Error('service unavailable'))
        .mockResolvedValueOnce(rows),
    };
    render(<BackupHistoryList workflowId="wf1" keepCount={3} api={api} />);

    const retry = await screen.findByRole('button', { name: /erneut versuchen/i });
    fireEvent.click(retry);

    expect(await screen.findByTestId('row-c')).toBeInTheDocument();
    expect(screen.queryByTestId('error-state')).not.toBeInTheDocument();
    expect(api.listBackups).toHaveBeenCalledTimes(2);
  });

  // ── M4: `exists: null` — the destination did not answer in time ─────────
  //
  // `GET /workflows/:id/backups` now gives each row a deadline, because an
  // offline NAS otherwise held the whole request open for as long as the OS
  // took to give up. A timed-out probe MUST NOT be reported as `false`:
  // telling somebody their backup is gone because a share was slow is a
  // confident wrong answer, and this list is where they would read it.
  const unknownRows = [
    {
      id: 'u1',
      path: 'd:\\s\\sich_20260905.7z',
      kind: 'archive',
      size: 3000,
      createdAt: 300,
      exists: null,
    },
  ];

  it('renders "not checkable" — not "gone" — for a row whose probe timed out', async () => {
    render(<BackupHistoryList workflowId="wf1" keepCount={0} api={mockApi(unknownRows)} />);
    await screen.findByTestId('row-u1');

    expect(screen.getByTestId('state-unknown-u1')).toHaveTextContent(/nicht prüfbar/i);
    // Neither of the two claims we are not entitled to make.
    expect(screen.queryByTestId('state-missing-u1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('state-present-u1')).not.toBeInTheDocument();
  });

  it('does not promise a mere ledger cleanup for an unknown row past keepCount', async () => {
    // `willPruneEntry` says "the entry will be removed" and is only true for a
    // file retention has already proved gone. For an unknown row the file is
    // presumed to be there, so the honest preview is the file-deletion one.
    render(<BackupHistoryList workflowId="wf1" keepCount={0} api={mockApi(unknownRows)} />);
    await screen.findByTestId('row-u1');
    expect(screen.queryByTestId('state-prune-entry-u1')).not.toBeInTheDocument();
  });
});

// Review 2026-11-12 (2) #168: the rows named only the file, so archives left
// in an older destination looked as if they were in the current one.
describe('BackupHistoryList — where each Sicherung is', () => {
  it('shows the folder of each row and the full path on hover', async () => {
    const data = [
      { id: 'n', path: 'M:\\Praxis_2.7z', kind: 'archive', size: 1, createdAt: 2, exists: true },
      {
        id: 'o',
        path: 'D:\\Backup\\Praxis_1.7z',
        kind: 'archive',
        size: 1,
        createdAt: 1,
        exists: true,
      },
    ];
    render(<BackupHistoryList workflowId="wf1" keepCount={0} api={mockApi(data)} />);
    const oldRow = await screen.findByTestId('row-o');
    expect(oldRow).toHaveTextContent('D:\\Backup');
    expect(within(oldRow).getByTitle('D:\\Backup\\Praxis_1.7z')).toHaveTextContent('Praxis_1.7z');
    expect(screen.getByTestId('row-n')).toHaveTextContent('M:\\');
  });

  // Review 2026-11-12 #98 layer 2: re-hash one archive on request.
  describe('Prüfen (#98)', () => {
    const hashed = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      path: `d:\\s\\sich_${id}.7z`,
      kind: 'archive',
      size: 1000,
      createdAt: 300,
      exists: true,
      sha256: 'ab'.repeat(32),
      ...over,
    });

    function renderWith(data: unknown[], verifyBackup = vi.fn()) {
      const api = { ...mockApi(data), verifyBackup };
      render(<BackupHistoryList workflowId="wf1" keepCount={0} api={api} />);
      return verifyBackup;
    }

    it('checks the archive and says when it is intact', async () => {
      const verify = renderWith([hashed('x')], vi.fn().mockResolvedValue('match'));
      const button = await screen.findByRole('button', { name: /Prüfen/ });
      fireEvent.click(button);
      const result = await screen.findByTestId('verify-result-x');
      await waitFor(() => expect(result).toHaveTextContent(de.backupHistory.verifyMatch));
      expect(verify).toHaveBeenCalledWith('wf1', 'x');
      expect(result.querySelector('[aria-hidden="true"]')).not.toBeNull();
    });

    it('says "Abweichung" when the hash differs', async () => {
      renderWith([hashed('x')], vi.fn().mockResolvedValue('mismatch'));
      fireEvent.click(await screen.findByRole('button', { name: /Prüfen/ }));
      const result = await screen.findByTestId('verify-result-x');
      await waitFor(() => expect(result).toHaveTextContent(/Abweichung/));
      expect(result).toHaveAttribute('title', de.backupHistory.verifyMismatchHint);
    });

    it('reports a size mismatch and a vanished archive in their own words', async () => {
      const verify = vi
        .fn()
        .mockResolvedValueOnce('size-mismatch')
        .mockResolvedValueOnce('missing');
      renderWith([hashed('x'), hashed('y', { createdAt: 200 })], verify);
      const [first, second] = await screen.findAllByRole('button', { name: /Prüfen/ });
      fireEvent.click(first!);
      await waitFor(() =>
        expect(screen.getByTestId('verify-result-x')).toHaveTextContent(
          de.backupHistory.sizeMismatch,
        ),
      );
      fireEvent.click(second!);
      await waitFor(() =>
        expect(screen.getByTestId('verify-result-y')).toHaveTextContent(de.backupHistory.missing),
      );
    });

    it('a failed check says so, never "intact"', async () => {
      renderWith([hashed('x')], vi.fn().mockRejectedValue(new Error('403')));
      fireEvent.click(await screen.findByRole('button', { name: /Prüfen/ }));
      const result = await screen.findByTestId('verify-result-x');
      await waitFor(() => expect(result).toHaveTextContent(de.backupHistory.verifyFailed));
      expect(result).not.toHaveTextContent(de.backupHistory.verifyMatch);
    });

    // Follow-up of #98: every failure showed the share hint — for the
    // route's own rate limit and for an archive that was replaced too.
    it.each([
      [429, 'rate-limited', de.jobs.errors.rateLimited],
      [409, 'artifact-changed', de.backupHistory.verifyChanged],
      [409, 'not-our-artifact', de.backupHistory.verifyChanged],
      [503, 'unreachable', de.backupHistory.verifyUnreachable],
      [403, 'PATH_POLICY', de.backupHistory.verifyFailed],
      [500, 'EIO', de.backupHistory.verifyFailed],
      [404, 'not-found', de.backupHistory.verifyNotPossible],
    ])('a %i %s says what happened', async (status, code, text) => {
      const err = new ServiceApiError(JSON.stringify({ error: 'x', code }), status);
      renderWith([hashed('x')], vi.fn().mockRejectedValue(err));
      fireEvent.click(await screen.findByRole('button', { name: /Prüfen/ }));
      const result = await screen.findByTestId('verify-result-x');
      await waitFor(() => expect(result).toHaveTextContent(text));
    });

    // Follow-up of #98: `exists === null` is a share that did not answer —
    // the check would hang on it.
    it('cannot check an archive whose share did not answer', async () => {
      renderWith([hashed('x', { exists: null })]);
      expect(await screen.findByRole('button', { name: /Prüfen/ })).toBeDisabled();
    });

    it('is busy while the check runs', async () => {
      let finish: (v: string) => void = () => undefined;
      renderWith(
        [hashed('x')],
        vi.fn().mockReturnValue(
          new Promise<string>((resolve) => {
            finish = resolve;
          }),
        ),
      );
      const button = await screen.findByRole('button', { name: /Prüfen/ });
      fireEvent.click(button);
      expect(button).toBeDisabled();
      expect(screen.getByTestId('verify-result-x')).toHaveTextContent(de.backupHistory.verifying);
      finish('match');
      await waitFor(() => expect(button).not.toBeDisabled());
    });

    it('cannot check a backup without a recorded hash, a folder or a missing file', async () => {
      renderWith([
        hashed('nohash', { sha256: null }),
        hashed('dir', { kind: 'directory', createdAt: 200 }),
        hashed('gone', { exists: false, createdAt: 100 }),
      ]);
      await screen.findByTestId('row-nohash');
      const noHash = within(screen.getByTestId('row-nohash')).getByRole('button', {
        name: /Prüfen/,
      });
      expect(noHash).toBeDisabled();
      expect(noHash).toHaveAttribute('title', de.backupHistory.verifyNoHash);
      expect(within(screen.getByTestId('row-dir')).queryByRole('button')).toBeNull();
      expect(
        within(screen.getByTestId('row-gone')).getByRole('button', { name: /Prüfen/ }),
      ).toBeDisabled();
    });

    it('shows no check column when the caller offers no verify', async () => {
      render(<BackupHistoryList workflowId="wf1" keepCount={0} api={mockApi([hashed('x')])} />);
      await screen.findByTestId('row-x');
      expect(screen.queryByRole('button', { name: /Prüfen/ })).toBeNull();
    });

    it('has the new texts in all five locales', () => {
      const keys = [
        'colCheck',
        'verify',
        'verifying',
        'verifyNoHash',
        'verifyMatch',
        'verifyMismatch',
        'verifyMismatchHint',
        'verifyFailed',
      ] as const;
      for (const locale of [de, en, es, fr, itLocale]) {
        for (const key of keys) expect(locale.backupHistory[key]).toMatch(/\S/);
      }
    });
  });
});
