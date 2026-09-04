// ---------------------------------------------------------------------------
// SyncVault — SimpleJobBuilderPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider, useNavigation } from '../context/NavigationContext.js';
import { SimpleJobBuilderPage } from './SimpleJobBuilderPage.js';

function NavigationSpy() {
  const { currentPage } = useNavigation();
  return <div data-testid="current-page">{currentPage}</div>;
}

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage="job-editor">
        {children}
        <NavigationSpy />
      </NavigationProvider>
    </I18nextProvider>
  );
}

/** Last JSON body POSTed to a URL matching `urlPart`. */
function lastPostBody(fetchMock: ReturnType<typeof vi.fn>, urlPart: string): unknown {
  const calls = fetchMock.mock.calls.filter(
    (c) => String(c[0]).includes(urlPart) && c[1]?.method === 'POST',
  );
  const last = calls[calls.length - 1];
  return last ? JSON.parse(String(last[1].body)) : undefined;
}

/** Advance past the template picker into the form via the given template. */
async function gotoForm(user: ReturnType<typeof userEvent.setup>, tpl = 'custom'): Promise<void> {
  await user.click(screen.getByTestId(`simple-template-${tpl}`));
}

/** Render the builder inside the standard providers wrapper. */
function renderBuilder(): ReturnType<typeof render> {
  return render(<SimpleJobBuilderPage />, { wrapper: Wrapper });
}

describe('SimpleJobBuilderPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders the template picker first for a new job', () => {
    renderBuilder();
    expect(screen.getByTestId('simple-job-builder')).toBeInTheDocument();
    expect(screen.getByTestId('simple-template-picker')).toBeInTheDocument();
    expect(screen.getByTestId('simple-template-two-way')).toBeInTheDocument();
    expect(screen.getByTestId('simple-template-backup')).toBeInTheDocument();
  });

  it('selecting "Eigener Job" opens the form', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    expect(screen.getByTestId('simple-name')).toBeInTheDocument();
  });

  it('a template pre-selects the mode (two-way)', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'two-way');
    expect(screen.getByTestId('simple-mode-two-way')).toBeChecked();
  });

  it('shows a validation error when saving an empty form', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.click(screen.getByTestId('simple-save'));
    expect(await screen.findByText('Bitte gib dem Job einen Namen.')).toBeInTheDocument();
  });

  it('creates a single-source local job and navigates to jobs', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ id: 'job-1' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();

    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Backup');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\a');
    await user.type(screen.getByTestId('simple-destination'), 'D:\\b');
    await user.click(screen.getByTestId('simple-when-manual'));
    await user.click(screen.getByTestId('simple-save'));

    await waitFor(() => {
      const body = lastPostBody(fetchMock, '/api/jobs') as Record<string, unknown>;
      expect(body).toMatchObject({
        name: 'Backup',
        type: 'backup',
        source: { type: 'local', path: 'C:\\a' },
        destination: { type: 'local', path: 'D:\\b' },
      });
    });
    expect(screen.getByTestId('current-page')).toHaveTextContent('jobs');
  });

  it('navigates to jobs when cancel is clicked', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.click(screen.getByTestId('simple-cancel'));
    expect(screen.getByTestId('current-page')).toHaveTextContent('jobs');
  });
});

describe('Sicherung mode fields', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function pickBackupMode(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(screen.getByTestId('simple-template-backup'));
  }

  it('hides the backup fields in copy mode', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await user.click(screen.getByTestId('simple-template-copy-change'));
    expect(screen.queryByTestId('simple-name-template')).not.toBeInTheDocument();
  });

  it('shows format, template and keep count in Sicherung mode', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    expect(screen.getByTestId('simple-backup-format')).toBeInTheDocument();
    expect(screen.getByTestId('simple-name-template')).toBeInTheDocument();
    expect(screen.getByTestId('simple-keep-count')).toBeInTheDocument();
  });

  // Deviation from the task-9 brief's given snippet for this test: the
  // brief's version never sets a destination, which would exercise the
  // leading-separator bug carried item (a) closes (see the "neutral
  // placeholder" test below), not the actual live-preview line. A
  // destination is set here so this test targets real preview behaviour.
  it('shows a live preview of the next artifact path', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    await user.type(screen.getByTestId('simple-destination'), 'D:\\Sicherungen');
    await user.type(screen.getByTestId('simple-name'), 'meinesicherung');
    await user.clear(screen.getByTestId('simple-name-template'));
    await user.type(screen.getByTestId('simple-name-template'), 'meinesicherung_%YYYY%MM%DD');
    expect(screen.getByTestId('backup-preview')).toHaveTextContent(/meinesicherung_\d{8}\.7z/);
  });

  // Carried item (a): previewBackupPath with an empty destination renders a
  // leading separator (`/meinesicherung_...`), which reads like a path at
  // the filesystem root. Nothing — or a neutral placeholder — until a
  // destination is chosen.
  it('shows a neutral placeholder instead of a path preview until a destination is chosen', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    await user.type(screen.getByTestId('simple-name'), 'meinesicherung');
    const preview = screen.getByTestId('backup-preview');
    expect(preview).not.toHaveTextContent('meinesicherung');
    expect(preview.textContent ?? '').not.toMatch(/^[/\\]/);
  });

  it('drops the extension from the preview when unpacked is chosen', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    await user.selectOptions(screen.getByTestId('simple-backup-format'), 'unpacked');
    expect(screen.getByTestId('backup-preview')).not.toHaveTextContent('.7z');
  });

  it('reports an invalid name template inline instead of saving', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    await user.clear(screen.getByTestId('simple-name-template'));
    await user.type(screen.getByTestId('simple-name-template'), 'a:b');
    await user.click(screen.getByTestId('simple-save'));
    expect(screen.getByTestId('simple-error-nameTemplate')).toBeInTheDocument();
  });

  it('pre-fills the template from the job name until the user edits it', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    await user.type(screen.getByTestId('simple-name'), 'meinesicherung');
    expect(screen.getByTestId('simple-name-template')).toHaveValue('meinesicherung_%YYYY%MM%DD');

    await user.clear(screen.getByTestId('simple-name-template'));
    await user.type(screen.getByTestId('simple-name-template'), 'eigenes');
    await user.type(screen.getByTestId('simple-name'), '2');
    // The user took over: renaming the job must not clobber their template.
    expect(screen.getByTestId('simple-name-template')).toHaveValue('eigenes');
  });

  it('gives every new control an accessible name', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    for (const id of ['simple-backup-format', 'simple-name-template', 'simple-keep-count']) {
      expect(screen.getByTestId(id)).toHaveAccessibleName();
    }
  });
});
