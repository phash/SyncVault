// ---------------------------------------------------------------------------
// SyncVault — JobEditorPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider, useNavigation } from '../context/NavigationContext.js';
import { JobEditorPage } from './JobEditorPage.js';

// ---------------------------------------------------------------------------
// Wrapper with navigation spy
// ---------------------------------------------------------------------------

/** Reads the currentPage from context and exposes it via data-testid. */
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Fill in step 1 fields so validation passes. */
async function fillStep1(user: ReturnType<typeof userEvent.setup>) {
  const nameInput = screen.getByLabelText('Job-Name');
  await user.clear(nameInput);
  await user.type(nameInput, 'My Test Job');
  // Select Backup type (first radio)
  const radios = screen.getAllByRole('radio');
  await user.click(radios[0]!);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('JobEditorPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ── Create mode ───────────────────────────────────────────────────────────

  describe('create mode', () => {
    it('should render the "Job erstellen" title', () => {
      render(<JobEditorPage />, { wrapper: Wrapper });
      expect(screen.getByRole('heading', { name: 'Job erstellen' })).toBeInTheDocument();
    });

    it('should start on step 1', () => {
      render(<JobEditorPage />, { wrapper: Wrapper });
      const [firstStep] = screen.getAllByRole('listitem');
      expect(firstStep).toHaveAttribute('aria-current', 'step');
    });

    it('should render the step 1 job name input', () => {
      render(<JobEditorPage />, { wrapper: Wrapper });
      expect(screen.getByLabelText('Job-Name')).toBeInTheDocument();
    });

    it('should render all 3 job type radio options', () => {
      render(<JobEditorPage />, { wrapper: Wrapper });
      const radios = screen.getAllByRole('radio');
      expect(radios).toHaveLength(3);
    });

    it('should render Cancel button', () => {
      render(<JobEditorPage />, { wrapper: Wrapper });
      expect(screen.getByRole('button', { name: 'Abbrechen' })).toBeInTheDocument();
    });

    it('should render Next button on step 1', () => {
      render(<JobEditorPage />, { wrapper: Wrapper });
      expect(screen.getByRole('button', { name: 'Weiter' })).toBeInTheDocument();
    });

    it('should not render a Back button on step 1', () => {
      render(<JobEditorPage />, { wrapper: Wrapper });
      expect(screen.queryByRole('button', { name: 'Zurück' })).not.toBeInTheDocument();
    });
  });

  // ── Validation ────────────────────────────────────────────────────────────

  describe('step 1 validation', () => {
    it('should show name-required error when Next is clicked without a name', async () => {
      const user = userEvent.setup();
      render(<JobEditorPage />, { wrapper: Wrapper });
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      // Multiple alerts may appear (name + type), check specific message
      // German: jobEditor.validation.nameRequired
      expect(screen.getByText('Ein Job-Name ist erforderlich.')).toBeInTheDocument();
    });

    it('should show type-required error when Next is clicked without selecting a type', async () => {
      const user = userEvent.setup();
      render(<JobEditorPage />, { wrapper: Wrapper });
      const nameInput = screen.getByLabelText('Job-Name');
      await user.type(nameInput, 'My Job');
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      // German: jobEditor.validation.typeRequired
      expect(screen.getByText('Bitte wählen Sie einen Job-Typ.')).toBeInTheDocument();
    });

    it('should not advance to step 2 when validation fails', async () => {
      const user = userEvent.setup();
      render(<JobEditorPage />, { wrapper: Wrapper });
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      // Still on step 1: job name input should still be visible
      expect(screen.getByLabelText('Job-Name')).toBeInTheDocument();
    });
  });

  // ── Step navigation ───────────────────────────────────────────────────────

  describe('step navigation', () => {
    it('should advance to step 2 when step 1 is valid', async () => {
      const user = userEvent.setup();
      render(<JobEditorPage />, { wrapper: Wrapper });
      await fillStep1(user);
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      // Step 2 title: jobEditor.step2.title = "Quelle & Ziel"
      expect(screen.getByRole('group', { name: 'Quelle & Ziel' })).toBeInTheDocument();
    });

    it('should show Back button on step 2', async () => {
      const user = userEvent.setup();
      render(<JobEditorPage />, { wrapper: Wrapper });
      await fillStep1(user);
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      expect(screen.getByRole('button', { name: 'Zurück' })).toBeInTheDocument();
    });

    it('should return to step 1 when Back is clicked on step 2', async () => {
      const user = userEvent.setup();
      render(<JobEditorPage />, { wrapper: Wrapper });
      await fillStep1(user);
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      await user.click(screen.getByRole('button', { name: 'Zurück' }));
      expect(screen.getByLabelText('Job-Name')).toBeInTheDocument();
    });

    it('should show step 2 source and destination sections', async () => {
      const user = userEvent.setup();
      render(<JobEditorPage />, { wrapper: Wrapper });
      await fillStep1(user);
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      // German: step2.source = "Quelle", step2.destination = "Ziel"
      expect(screen.getByText('Quelle')).toBeInTheDocument();
      expect(screen.getByText('Ziel')).toBeInTheDocument();
    });

    it('should reach step 5 (summary) and show Save button', async () => {
      const user = userEvent.setup();
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: () => Promise.resolve({}),
        }),
      );
      render(<JobEditorPage />, { wrapper: Wrapper });

      // Step 1 → 2
      await fillStep1(user);
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      // Step 2 → 3 (source/destination have default paths, local type passes validation only if path is non-empty)
      // The step 2 validator requires local paths. Default paths are empty, so we skip to avoid validation issues.
      // Let's fill in source path
      const sourcePath = document.getElementById('source-path') as HTMLInputElement;
      await user.clear(sourcePath);
      await user.type(sourcePath, 'C:\\source');
      const destPath = document.getElementById('destination-path') as HTMLInputElement;
      await user.clear(destPath);
      await user.type(destPath, 'D:\\dest');
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      // Step 3 → 4: default trigger (Manual) is set, so validation passes
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      // Step 4 → 5
      await user.click(screen.getByRole('button', { name: 'Weiter' }));
      // Now on step 5 — Save button replaces Next
      expect(screen.getByRole('button', { name: 'Speichern' })).toBeInTheDocument();
    });
  });

  // ── Cancel ────────────────────────────────────────────────────────────────

  describe('cancel', () => {
    it('should navigate to the jobs page when Cancel is clicked', async () => {
      const user = userEvent.setup();
      render(<JobEditorPage />, { wrapper: Wrapper });
      await user.click(screen.getByRole('button', { name: 'Abbrechen' }));
      expect(screen.getByTestId('current-page')).toHaveTextContent('jobs');
    });
  });

  // ── Edit mode ─────────────────────────────────────────────────────────────

  describe('edit mode', () => {
    it('should render the "Job bearbeiten" title when jobId is provided', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              id: 'job-1',
              name: 'Existing Job',
              description: 'desc',
              type: 'backup',
              source: { type: 'local', path: 'C:\\src' },
              destination: { type: 'local', path: 'D:\\dst' },
              triggers: [{ type: 'manual' }],
              filters: { include: [], exclude: [], includeHidden: false },
              options: {
                conflictStrategy: 'newer-wins',
                retryCount: 3,
                retryDelayMs: 5000,
                versionBackup: false,
                deleteOrphans: false,
              },
              enabled: true,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            }),
        }),
      );

      render(<JobEditorPage jobId="job-1" />, { wrapper: Wrapper });
      expect(await screen.findByRole('heading', { name: 'Job bearbeiten' })).toBeInTheDocument();
    });

    it('should populate job name from fetched data in edit mode', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              id: 'job-1',
              name: 'Existing Job',
              description: 'desc',
              type: 'backup',
              source: { type: 'local', path: 'C:\\src' },
              destination: { type: 'local', path: 'D:\\dst' },
              triggers: [{ type: 'manual' }],
              filters: { include: [], exclude: [], includeHidden: false },
              options: {
                conflictStrategy: 'newer-wins',
                retryCount: 3,
                retryDelayMs: 5000,
                versionBackup: false,
                deleteOrphans: false,
              },
              enabled: true,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            }),
        }),
      );

      render(<JobEditorPage jobId="job-1" />, { wrapper: Wrapper });
      await screen.findByRole('heading', { name: 'Job bearbeiten' });
      expect(screen.getByLabelText('Job-Name')).toHaveValue('Existing Job');
    });
  });

  // ── Step indicator ────────────────────────────────────────────────────────

  describe('step indicator', () => {
    it('should render 5 step items', () => {
      render(<JobEditorPage />, { wrapper: Wrapper });
      const steps = screen.getAllByRole('listitem');
      expect(steps).toHaveLength(5);
    });

    it('should mark step 1 as active with aria-current="step"', () => {
      render(<JobEditorPage />, { wrapper: Wrapper });
      const steps = screen.getAllByRole('listitem');
      expect(steps[0]).toHaveAttribute('aria-current', 'step');
    });

    it('should not mark other steps as active initially', () => {
      render(<JobEditorPage />, { wrapper: Wrapper });
      const steps = screen.getAllByRole('listitem');
      for (let i = 1; i < steps.length; i++) {
        expect(steps[i]).not.toHaveAttribute('aria-current');
      }
    });
  });
});

// ---------------------------------------------------------------------------
// A failed save must be visible
// ---------------------------------------------------------------------------
// `handleSave` caught the failure and did nothing behind a `// TODO: show
// error toast via design system`. On success the page navigates away; on
// failure it just sat there, so the only signal that the job had NOT been
// created was the absence of a navigation the user had no reason to expect.
// A job the user believes exists but does not is a backup that never runs.
describe('JobEditorPage — a failed save is announced', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function reachSummary(user: ReturnType<typeof userEvent.setup>) {
    await fillStep1(user);
    await user.click(screen.getByRole('button', { name: 'Weiter' }));
    const sourcePath = document.getElementById('source-path') as HTMLInputElement;
    await user.clear(sourcePath);
    await user.type(sourcePath, 'C:\\source');
    const destPath = document.getElementById('destination-path') as HTMLInputElement;
    await user.clear(destPath);
    await user.type(destPath, 'D:\\dest');
    await user.click(screen.getByRole('button', { name: 'Weiter' }));
    await user.click(screen.getByRole('button', { name: 'Weiter' }));
    await user.click(screen.getByRole('button', { name: 'Weiter' }));
  }

  it('tells the user the job was not created when the API rejects', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    render(<JobEditorPage />, { wrapper: Wrapper });

    await reachSummary(user);
    await user.click(screen.getByRole('button', { name: 'Speichern' }));

    const alert = await screen.findByTestId('job-editor-save-error');
    expect(alert).toBeInTheDocument();
    // The wording has to say the job was NOT created — "something went wrong"
    // leaves the user guessing whether to try again or look for the job.
    expect(alert.textContent).toMatch(/NICHT angelegt/i);
    // And it must not have navigated away as if it had worked.
    expect(screen.getByRole('button', { name: 'Speichern' })).toBeInTheDocument();
  });

  it('tells the user when the API answers with an error status', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: 'Invalid job data' }),
      }),
    );
    render(<JobEditorPage />, { wrapper: Wrapper });

    await reachSummary(user);
    await user.click(screen.getByRole('button', { name: 'Speichern' }));

    expect(await screen.findByTestId('job-editor-save-error')).toBeInTheDocument();
  });
});
