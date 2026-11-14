// ---------------------------------------------------------------------------
// SyncVault — Pipeline Editor Page Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { useEffect } from 'react';
import { PipelineEditorPage } from './PipelineEditorPage.js';
import { NavigationProvider, useNavigation } from '../context/NavigationContext.js';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { ServiceApiError } from '../hooks/useServiceApi.js';

// Mock the service API
const JOB_FIXTURE = {
  id: 'job-1',
  name: 'Test Job',
  description: '',
  type: 'backup',
  source: { type: 'local', path: 'C:\\Test' },
  destination: { type: 'local', path: 'D:\\Backup' },
  triggers: [{ type: 'manual' }],
  filters: {},
  options: {
    conflictStrategy: 'newer-wins',
    deleteOrphans: false,
  },
  enabled: true,
  createdAt: Date.now(),
  updatedAt: Date.now(),
};

const mockCreateJob = vi.fn().mockResolvedValue({ id: 'new-job' });
const mockUpdateJob = vi.fn().mockResolvedValue({ id: 'job-1' });
const mockFetchJob = vi.fn();
const mockFetchWorkflow = vi.fn();
const mockRunJob = vi.fn();
const mockRunWorkflow = vi.fn();
const mockCreateWorkflow = vi.fn();
const mockUpdateWorkflow = vi.fn();
const mockDeleteJob = vi.fn();
const mockCheckPath = vi.fn();
const mockFetchAllowedRoots = vi.fn();
const mockSaveAllowedRoots = vi.fn();

vi.mock('../hooks/useServiceApi.js', async (importOriginal) => ({
  // The real ServiceApiError: the save-error mapping checks `instanceof`.
  ...(await importOriginal<typeof import('../hooks/useServiceApi.js')>()),
  useServiceApi: () => ({
    fetchJob: mockFetchJob,
    fetchWorkflow: mockFetchWorkflow,
    createJob: mockCreateJob,
    updateJob: mockUpdateJob,
    runJob: mockRunJob,
    runWorkflow: mockRunWorkflow,
    createWorkflow: mockCreateWorkflow,
    updateWorkflow: mockUpdateWorkflow,
    deleteJob: mockDeleteJob,
    checkPath: mockCheckPath,
    fetchAllowedRoots: mockFetchAllowedRoots,
    saveAllowedRoots: mockSaveAllowedRoots,
  }),
}));

// `requiresWorkflowApi` is a pass-through to the real compiler unless a test
// overrides it — the job→workflow conversion test needs a JOB graph that
// the editor must save through the workflow API (APP-19) without driving
// React Flow's drag-and-drop in jsdom.
const requiresWorkflowApiOverride: { value: boolean | null } = { value: null };
// (2) #47: the job compiler refusing a conflict choice, without driving the
// node's config form through React Flow in jsdom.
const compileRefusesConflict: { value: string | null } = { value: null };
vi.mock('../pipeline/compiler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pipeline/compiler.js')>();
  return {
    ...actual,
    requiresWorkflowApi: (...args: Parameters<typeof actual.requiresWorkflowApi>) =>
      requiresWorkflowApiOverride.value ?? actual.requiresWorkflowApi(...args),
    compilePipeline: (...args: Parameters<typeof actual.compilePipeline>) => {
      if (compileRefusesConflict.value !== null) {
        throw new actual.JobConflictUnsupportedError(compileRefusesConflict.value);
      }
      return actual.compilePipeline(...args);
    },
  };
});

beforeEach(() => {
  requiresWorkflowApiOverride.value = null;
  compileRefusesConflict.value = null;
  mockFetchJob.mockReset().mockResolvedValue(JOB_FIXTURE);
  mockFetchWorkflow.mockReset();
  mockRunJob.mockReset().mockResolvedValue({ runId: 'run-1' });
  mockRunWorkflow.mockReset().mockResolvedValue({ runId: 'run-1' });
  mockCreateWorkflow.mockReset().mockResolvedValue({ id: 'wf-new' });
  mockUpdateWorkflow.mockReset().mockResolvedValue({ id: 'wf-1' });
  mockDeleteJob.mockReset().mockResolvedValue(undefined);
  mockUpdateJob.mockClear();
  mockCheckPath.mockReset().mockResolvedValue({ status: 'allowed', access: 'ok' });
  mockFetchAllowedRoots.mockReset().mockResolvedValue(['C:\\Users\\me\\Documents']);
  mockSaveAllowedRoots.mockReset().mockResolvedValue(undefined);
});

// Mock ResizeObserver for React Flow
beforeEach(() => {
  globalThis.ResizeObserver = class ResizeObserver {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  };
});

function renderWithProviders(
  initialPage: 'job-editor' = 'job-editor',
  params: Record<string, string> = {},
) {
  return render(
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage={initialPage} initialParams={params}>
        <PipelineEditorPage />
      </NavigationProvider>
    </I18nextProvider>,
  );
}

/**
 * Review 2026-11-12 #35: the conversion and the leave question are the shared
 * dialog, never window.confirm. Answers it with `label`.
 */
async function answerDialog(label: string): Promise<HTMLElement> {
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByRole('button', { name: label }));
  return dialog;
}
const CONVERT_OK = (): string => i18n.t('jobs.convertOk');
const CANCEL = (): string => i18n.t('common.cancel');

describe('PipelineEditorPage', () => {
  it('renders the pipeline editor container', () => {
    renderWithProviders();
    expect(screen.getByTestId('pipeline-editor')).toBeInTheDocument();
  });

  it('shows the toolbar with job name input', () => {
    renderWithProviders();
    const toolbar = screen.getByRole('toolbar');
    const input = toolbar.querySelector('input[type="text"]');
    expect(input).toBeInTheDocument();
  });

  it('shows close button in toolbar (no unsaved changes yet)', () => {
    renderWithProviders();
    const toolbar = screen.getByRole('toolbar');
    expect(toolbar).toBeInTheDocument();
    // At minimum the Close/Cancel button exists
    const buttons = toolbar.querySelectorAll('button');
    expect(buttons.length).toBeGreaterThanOrEqual(1);
  });

  it('renders canvas container in create mode', () => {
    renderWithProviders();
    expect(screen.getByTestId('pipeline-canvas')).toBeInTheDocument();
  });

  it('shows "Add folder" FAB button', () => {
    renderWithProviders();
    expect(screen.getByRole('button', { name: /Ordner hinzufügen/i })).toBeInTheDocument();
  });

  it('shows "Add action" FAB button', () => {
    renderWithProviders();
    expect(screen.getByRole('button', { name: /Aktion hinzufügen/i })).toBeInTheDocument();
  });

  it('"Add folder" button opens suggestion popup when clicked', async () => {
    renderWithProviders();
    const addFolderBtn = screen.getByRole('button', { name: /Ordner hinzufügen/i });
    fireEvent.click(addFolderBtn);
    await waitFor(() => {
      expect(document.querySelector('.sv-suggestion-popup')).toBeInTheDocument();
    });
  });

  it('shows name error alert when trying to save without a name', async () => {
    renderWithProviders();
    // Make the editor dirty so the save button appears (change something)
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.change(input, { target: { value: '' } }); // clear name
    const saveBtn = await screen.findByRole('button', { name: /Speichern/i });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
    });
  });

  it('shows API save error alert when createJob rejects', async () => {
    mockCreateJob.mockRejectedValueOnce(new Error('Network error'));
    renderWithProviders();
    const input = screen.getByRole('textbox');
    // Set a name so validation passes
    fireEvent.change(input, { target: { value: 'My Job' } });
    const saveBtn = await screen.findByRole('button', { name: /Speichern/i });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
    });
  });

  it('clears name error when user types a name', async () => {
    renderWithProviders();
    const input = screen.getByRole('textbox');
    // Trigger a dirty + empty-name save attempt
    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.change(input, { target: { value: '' } });
    const saveBtn = await screen.findByRole('button', { name: /Speichern/i });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
    });
    //     // Now type a name — name-specific error should clear
    fireEvent.change(input, { target: { value: 'My Job' } });
    await waitFor(() => {
      // aria-invalid cleared on the input
      expect(input.getAttribute('aria-invalid')).toBe('false');
      // name error span is gone
      expect(document.getElementById('sv-toolbar-name-error')).not.toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// Review-round fixes
// ---------------------------------------------------------------------------

/** Render with a captured `navigate` so params can change WITHOUT a remount. */
function renderWithNavigator(params: Record<string, string>): {
  navigate: ReturnType<typeof useNavigation>['navigate'];
  currentPage: () => string;
} {
  let navigateFn: ReturnType<typeof useNavigation>['navigate'] = () => {
    throw new Error('navigate captured before mount');
  };
  let page = '';
  function NavTrigger(): null {
    const { navigate, currentPage } = useNavigation();
    useEffect(() => {
      navigateFn = navigate;
      page = currentPage;
    });
    return null;
  }
  render(
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage="job-editor" initialParams={params}>
        <PipelineEditorPage />
        <NavTrigger />
      </NavigationProvider>
    </I18nextProvider>,
  );
  return { navigate: (p, prm) => navigateFn(p, prm), currentPage: () => page };
}

describe('PipelineEditorPage — failed load (APP-11)', () => {
  it('shows an error with a retry instead of an editable (empty or stale) graph', async () => {
    mockFetchJob.mockRejectedValueOnce(new Error('service down'));
    renderWithProviders('job-editor', { jobId: 'job-1' });

    expect(await screen.findByTestId('pipeline-load-error')).toBeInTheDocument();
    // No toolbar → no Save button that could overwrite the entity.
    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Speichern/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Erneut versuchen/i }));
    expect(await screen.findByRole('toolbar')).toBeInTheDocument();
    expect(mockFetchJob).toHaveBeenCalledTimes(2);
  });

  it('never shows the previous entity under a new id while the new one loads', async () => {
    const { navigate } = renderWithNavigator({ jobId: 'job-1' });
    const nameInput = await screen.findByDisplayValue('Test Job');
    expect(nameInput).toBeInTheDocument();

    // job-2 never resolves: the editor must sit in its loading state, not
    // keep job-1's graph + name on screen with a Save wired to job-2.
    mockFetchJob.mockReturnValueOnce(new Promise(() => {}));
    act(() => navigate('job-editor', { jobId: 'job-2', advanced: '1' }));

    await waitFor(() => {
      expect(screen.queryByDisplayValue('Test Job')).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument();
    expect(mockFetchJob).toHaveBeenLastCalledWith('job-2');
  });
});

describe('PipelineEditorPage — run now (APP-7)', () => {
  it('announces a failed start instead of swallowing it', async () => {
    mockRunJob.mockRejectedValueOnce(new Error('503'));
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const runBtn = await screen.findByRole('button', { name: /Ausführen|Jetzt starten|Starten/i });
    fireEvent.click(runBtn);
    expect(await screen.findByTestId('pipeline-run-error')).toHaveTextContent(
      /Lauf konnte nicht gestartet werden/i,
    );
  });

  it('disables the run button while the start request is in flight', async () => {
    let resolveRun: (v: { runId: string }) => void = () => {};
    mockRunJob.mockReturnValueOnce(
      new Promise((r) => {
        resolveRun = r;
      }),
    );
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const runBtn = await screen.findByRole('button', { name: /Ausführen|Jetzt starten|Starten/i });
    fireEvent.click(runBtn);
    await waitFor(() => expect(runBtn).toBeDisabled());
    fireEvent.click(runBtn);
    expect(mockRunJob).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRun({ runId: 'r' });
    });
    await waitFor(() => expect(runBtn).not.toBeDisabled());
  });
});

// Review 2026-11-12 #31 / #79: the advanced editor dropped unsaved input on
// Cancel or the sidebar, and a pairing reload wiped it.
describe('PipelineEditorPage — unsaved input', () => {
  afterEach(() => vi.restoreAllMocks());

  it('asks before Cancel drops a changed pipeline, and stays when declined', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Test Job 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Abbrechen' }));
    await answerDialog(CANCEL());
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('pipeline-editor')).toBeInTheDocument();
  });

  it('does not ask after a successful save', async () => {
    requiresWorkflowApiOverride.value = false;
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Test Job 2' } });
    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
    await waitFor(() => expect(mockUpdateJob).toHaveBeenCalled());
    // The navigation after the save is the one that would ask.
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

// Review 2026-11-12 #120: the jobs page is told what was saved.
describe('PipelineEditorPage — after a save (#120)', () => {
  function ParamsProbe() {
    const { currentPage, params } = useNavigation();
    return <div data-testid="nav-probe">{JSON.stringify({ currentPage, params })}</div>;
  }
  function renderWithProbe(params: Record<string, string>) {
    return render(
      <I18nextProvider i18n={i18n}>
        <NavigationProvider initialPage="job-editor" initialParams={params}>
          <PipelineEditorPage />
          <ParamsProbe />
        </NavigationProvider>
      </I18nextProvider>,
    );
  }

  it('passes the saved job id and name on to the jobs page', async () => {
    requiresWorkflowApiOverride.value = false;
    renderWithProbe({ jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Test Job 2' } });
    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));

    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId('nav-probe').textContent ?? '{}')).toEqual({
        currentPage: 'jobs',
        params: { saved: 'job-1', savedName: 'Test Job 2' },
      }),
    );
  });
});

describe('PipelineEditorPage — undo shortcut (APP-26)', () => {
  it('leaves Ctrl+Z to the text field while the user is typing', async () => {
    renderWithProviders();
    const input = screen.getByRole('textbox');
    // fireEvent returns false when the handler called preventDefault().
    const notPrevented = fireEvent.keyDown(input, { key: 'z', ctrlKey: true });
    expect(notPrevented).toBe(true);
    expect(fireEvent.keyDown(input, { key: 'y', ctrlKey: true })).toBe(true);
  });

  it('still handles Ctrl+Z on the canvas', () => {
    renderWithProviders();
    const notPrevented = fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    expect(notPrevented).toBe(false);
  });
});

describe('PipelineEditorPage — workflow-only nodes on a job (APP-19)', () => {
  async function editJobAndSave(): Promise<void> {
    requiresWorkflowApiOverride.value = true;
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Test Job 2' } });
    fireEvent.click(await screen.findByRole('button', { name: /Speichern/i }));
  }

  it('converts: creates a workflow, then deletes the job — never PATCHes /workflows/<jobId>', async () => {
    // The conversion deletes the job (and its Undo copies): confirmed.
    await editJobAndSave();
    await answerDialog(CONVERT_OK());
    await waitFor(() => expect(mockDeleteJob).toHaveBeenCalledWith('job-1'));
    expect(mockCreateWorkflow).toHaveBeenCalledTimes(1);
    expect(mockUpdateWorkflow).not.toHaveBeenCalled();
    // order: create BEFORE delete — a failed create must never lose the job
    expect(mockCreateWorkflow.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeleteJob.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('converts nothing when the user declines losing the job and its restore copies', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    await editJobAndSave();
    const dialog = await answerDialog(CANCEL());
    expect(dialog).toHaveTextContent(i18n.t('jobs.convertConfirm'));
    expect(confirm).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(mockCreateWorkflow).not.toHaveBeenCalled();
    expect(mockDeleteJob).not.toHaveBeenCalled();
  });

  it('on a failed delete reports partial success, and the retry ONLY deletes (no duplicate workflow)', async () => {
    // The conversion deletes the job (and its Undo copies): confirmed.
    mockDeleteJob.mockRejectedValueOnce(new Error('500'));
    await editJobAndSave();
    await answerDialog(CONVERT_OK());
    expect(await screen.findByText(/alte Job konnte nicht entfernt werden/i)).toBeInTheDocument();
    expect(mockCreateWorkflow).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
    await waitFor(() => expect(mockDeleteJob).toHaveBeenCalledTimes(2));
    expect(mockCreateWorkflow).toHaveBeenCalledTimes(1);
  });
});

// Review 2026-11-12 #38: undo was off by one — the first undo did nothing,
// later ones reverted two actions and the newest state could not be redone.
describe('PipelineEditorPage — undo / redo history (#38)', () => {
  let now = 1_000;
  beforeEach(() => {
    // Node ids come from Date.now(); two adds in one millisecond would share one.
    now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 7));
  });
  afterEach(() => vi.restoreAllMocks());

  const realNodeCount = (): number =>
    document.querySelectorAll('.react-flow__node[data-id^="node-"]').length;

  async function addLocalFolder(): Promise<void> {
    fireEvent.click(screen.getByRole('button', { name: /Ordner hinzufügen/i }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Lokaler Ordner/i }));
  }

  it('undoes the first change, and redo brings it back', async () => {
    renderWithProviders();
    await addLocalFolder();
    await waitFor(() => expect(realNodeCount()).toBe(1));
    const undoBtn = screen.getByRole('button', { name: 'Rückgängig' });
    expect(undoBtn).toBeEnabled();

    fireEvent.click(undoBtn);
    await waitFor(() => expect(realNodeCount()).toBe(0));
    const redoBtn = screen.getByRole('button', { name: 'Wiederholen' });
    expect(redoBtn).toBeEnabled();

    fireEvent.click(redoBtn);
    await waitFor(() => expect(realNodeCount()).toBe(1));
  });

  it('one Ctrl+Z reverts exactly one change', async () => {
    renderWithProviders();
    await addLocalFolder();
    await addLocalFolder();
    await waitFor(() => expect(realNodeCount()).toBe(2));
    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(realNodeCount()).toBe(1));
  });
});

// Review 2026-11-12 (3) #146: a palette entry did nothing on Enter, Space
// or a click; only a drag added a block.
describe('PipelineEditorPage — adding a block from the palette (#146)', () => {
  const realNodeCount = (): number =>
    document.querySelectorAll('.react-flow__node[data-id^="node-"]').length;

  it('adds the block with its settings open, and undo takes it away', async () => {
    renderWithProviders();
    const palette = screen.getByRole('complementary', { name: 'Bausteine' });
    const first = within(palette).getAllByRole('button')[0];
    if (first === undefined) throw new Error('empty palette');
    fireEvent.click(first);
    await waitFor(() => expect(realNodeCount()).toBe(1));
    await waitFor(() =>
      expect(document.querySelector('.sv-pipeline-node__inline-config')).not.toBeNull(),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Rückgängig' }));
    await waitFor(() => expect(realNodeCount()).toBe(0));
  });

  // Review of fix run 4: the clicked block landed exactly on the '+'
  // placeholder and covered it — the mouse could no longer reach '+'.
  it('never puts the block on top of the add-node placeholder', async () => {
    renderWithProviders();
    const palette = screen.getByRole('complementary', { name: 'Bausteine' });
    const first = within(palette).getAllByRole('button')[0];
    if (first === undefined) throw new Error('empty palette');
    fireEvent.click(first);
    await waitFor(() => expect(realNodeCount()).toBe(1));
    const block = document.querySelector<HTMLElement>('.react-flow__node[data-id^="node-"]');
    const plus = document.querySelector<HTMLElement>('.react-flow__node[data-id^="add-node"]');
    expect(block?.style.transform).toBeTruthy();
    expect(plus?.style.transform).toBeTruthy();
    expect(block?.style.transform).not.toBe(plus?.style.transform);
  });
});

describe('PipelineEditorPage — Run with unsaved changes (#40)', () => {
  it('does not start the stored version while edits are unsaved', async () => {
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Test Job 2' } });
    fireEvent.click(screen.getByRole('button', { name: /Ausführen/i }));
    expect(mockRunJob).not.toHaveBeenCalled();
    expect(mockRunWorkflow).not.toHaveBeenCalled();
  });

  it('starts the job when nothing was changed', async () => {
    renderWithProviders('job-editor', { jobId: 'job-1' });
    await screen.findByDisplayValue('Test Job');
    fireEvent.click(screen.getByRole('button', { name: /Ausführen/i }));
    await waitFor(() => expect(mockRunJob).toHaveBeenCalledWith('job-1'));
  });
});

// Review 2026-11-12 #4 / #6 / #39: saving an existing job from the advanced
// editor asked to convert it into a workflow (refused by the service), and the
// job path would have turned a mirror into a plain, re-enabled copy job.
describe('PipelineEditorPage — saving an existing job (#4 / #6 / #39)', () => {
  const MIRROR_OFF = {
    ...JOB_FIXTURE,
    type: 'sync-one',
    options: { conflictStrategy: 'source-wins', deleteOrphans: true },
    enabled: false,
  };
  afterEach(() => vi.restoreAllMocks());

  it('updates the job in place and keeps its mode, options and off state', async () => {
    mockFetchJob.mockResolvedValue(MIRROR_OFF);
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Spiegel' } });
    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
    await waitFor(() => expect(mockUpdateJob).toHaveBeenCalledTimes(1));
    expect(mockUpdateJob).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({
        name: 'Spiegel',
        type: 'sync-one',
        options: { conflictStrategy: 'source-wins', deleteOrphans: true },
        enabled: false,
      }),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mockCreateWorkflow).not.toHaveBeenCalled();
    expect(mockDeleteJob).not.toHaveBeenCalled();
  });

  it('refuses to turn a mirror into a workflow, which would drop its mode', async () => {
    requiresWorkflowApiOverride.value = true;
    mockFetchJob.mockResolvedValue(MIRROR_OFF);
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Spiegel' } });
    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
    expect(await screen.findByText(/Spiegeln oder Abgleichen/i)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mockCreateWorkflow).not.toHaveBeenCalled();
    expect(mockDeleteJob).not.toHaveBeenCalled();
  });

  // A Backup job never deletes at the destination, whatever deleteOrphans
  // says — it copies plainly, so it converts like any other Backup job.
  it('converts a Backup job stored with deleteOrphans after the confirm', async () => {
    requiresWorkflowApiOverride.value = true;
    mockFetchJob.mockResolvedValue({
      ...JOB_FIXTURE,
      type: 'backup',
      options: { conflictStrategy: 'newer-wins', deleteOrphans: true },
    });
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Kopie' } });
    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
    await answerDialog(CONVERT_OK());
    await waitFor(() => expect(mockCreateWorkflow).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/Spiegeln oder Abgleichen/i)).not.toBeInTheDocument();
  });
});

// Review 2026-11-12 (3) #175: a workflow has no integrity check. Converting a
// job that hashes every file dropped the check without a word.
describe('PipelineEditorPage — converting a job with the integrity check (#175)', () => {
  afterEach(() => vi.restoreAllMocks());

  async function convert(verifyIntegrity: boolean | undefined): Promise<void> {
    requiresWorkflowApiOverride.value = true;
    mockFetchJob.mockResolvedValue({
      ...JOB_FIXTURE,
      options: {
        conflictStrategy: 'newer-wins',
        deleteOrphans: false,
        ...(verifyIntegrity !== undefined ? { verifyIntegrity } : {}),
      },
    });
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Kopie' } });
    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
  }

  it('refuses, names the reason and asks nothing', async () => {
    await convert(true);
    expect(await screen.findByText(/Integritätsprüfung/i)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(mockCreateWorkflow).not.toHaveBeenCalled();
    expect(mockDeleteJob).not.toHaveBeenCalled();
  });

  it('converts a job without the check as before', async () => {
    await convert(false);
    await answerDialog(CONVERT_OK());
    await waitFor(() => expect(mockCreateWorkflow).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/Integritätsprüfung/i)).not.toBeInTheDocument();
  });
});

// Review 2026-11-12 (3) #13: the editor saved folders that were never
// granted; the next scheduled run failed with PATH_NOT_ALLOWED.
describe('PipelineEditorPage — folders are checked before a save (#13)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renameAndSave(): Promise<void> {
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Umbenannt' } });
    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
  }

  // Review of fix run 4: the folder check can take seconds (a sleeping NAS);
  // an edit made meanwhile was dropped — the save compiled the graph as it
  // was when Save was clicked and then cleared the dirty flag.
  it('saves what the user changed while the folders were being checked', async () => {
    let release: () => void = () => undefined;
    let first = true;
    mockCheckPath.mockImplementation(() => {
      if (!first) return Promise.resolve({ status: 'allowed', access: 'ok' });
      first = false;
      return new Promise((resolve) => {
        release = () => resolve({ status: 'allowed', access: 'ok' });
      });
    });
    await renameAndSave();
    await waitFor(() => expect(mockCheckPath).toHaveBeenCalled());
    fireEvent.change(screen.getByDisplayValue('Umbenannt'), { target: { value: 'Später' } });
    act(() => release());
    await waitFor(() => expect(mockUpdateJob).toHaveBeenCalledTimes(1));
    expect(mockUpdateJob).toHaveBeenCalledWith(
      'job-1',
      expect.objectContaining({ name: 'Später' }),
    );
  });

  it('refuses a typed folder that is not granted, and opens its step', async () => {
    mockCheckPath.mockImplementation((p: string) =>
      Promise.resolve(
        p === 'D:\\Backup'
          ? { status: 'not-allowed', access: 'ok' }
          : { status: 'allowed', access: 'ok' },
      ),
    );
    await renameAndSave();
    expect(await screen.findByText(/darf einen Ordner dieser Pipeline/i)).toBeInTheDocument();
    expect(mockUpdateJob).not.toHaveBeenCalled();
    expect(mockSaveAllowedRoots).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        document.querySelector(
          '.react-flow__node[data-id="node-2"] .sv-pipeline-node__inline-config',
        ),
      ).not.toBeNull(),
    );
  });

  it('refuses a system folder with its own reason', async () => {
    mockCheckPath.mockImplementation((p: string) =>
      Promise.resolve(
        p === 'C:\\Test'
          ? { status: 'denied', access: 'ok', reason: 'protected' }
          : { status: 'allowed', access: 'ok' },
      ),
    );
    await renameAndSave();
    expect(await screen.findByText(/Systemordner/i)).toBeInTheDocument();
    expect(mockUpdateJob).not.toHaveBeenCalled();
  });

  it('grants a folder picked in the dialog before saving, even when the step was confirmed at once', async () => {
    vi.stubGlobal('syncvault', { dialog: { openDirectory: async () => 'E:\\Praxis' } });
    let granted = false;
    mockSaveAllowedRoots.mockImplementation(() => {
      granted = true;
      return Promise.resolve();
    });
    mockCheckPath.mockImplementation((p: string) =>
      Promise.resolve(
        p === 'E:\\Praxis' && !granted
          ? { status: 'not-allowed', access: 'ok' }
          : { status: 'allowed', access: 'ok' },
      ),
    );
    renderWithProviders('job-editor', { jobId: 'job-1' });
    await screen.findByDisplayValue('Test Job');
    const sourceNode = await waitFor(() => {
      const n = document.querySelector<HTMLElement>('.react-flow__node[data-id="node-0"]');
      if (!n) throw new Error('source node not rendered');
      return n;
    });
    sourceNode.focus();
    fireEvent.keyDown(sourceNode, { key: 'Enter' });
    await waitFor(() => {
      if (!document.getElementById('cfg-node-0-path')) throw new Error('form not open');
    });
    const form = document.querySelector<HTMLElement>('.sv-pipeline-node__inline-config');
    if (!form) throw new Error('form not open');
    // React Flow keeps an unmeasured node invisible in jsdom, and role
    // queries give hidden elements no name: the buttons are found by class.
    const browse = form.querySelector<HTMLElement>('.sv-node-config-panel__browse');
    const apply = form.querySelector<HTMLElement>('.sv-btn--primary');
    if (!browse || !apply) throw new Error('form buttons missing');
    fireEvent.click(browse);
    await waitFor(() =>
      expect(document.getElementById('cfg-node-0-path')).toHaveValue('E:\\Praxis'),
    );
    // Confirmed at once: the notice under the field never got to grant.
    fireEvent.click(apply);
    expect(mockSaveAllowedRoots).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
    await waitFor(() => expect(mockUpdateJob).toHaveBeenCalledTimes(1));
    expect(mockSaveAllowedRoots).toHaveBeenCalledWith(['C:\\Users\\me\\Documents', 'E:\\Praxis']);
    expect(mockSaveAllowedRoots.mock.invocationCallOrder[0]).toBeLessThan(
      mockUpdateJob.mock.invocationCallOrder[0] ?? 0,
    );
  });
});

// Review 2026-11-12 #37: a refused save always said "try again", although a
// retry can never help; the simple builder names the reason.
describe('PipelineEditorPage — why a save was refused (#37)', () => {
  afterEach(() => vi.restoreAllMocks());

  async function renameAndSave(): Promise<void> {
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Test Job 2' } });
    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
  }

  it('names a folder overlap the service refused', async () => {
    mockUpdateJob.mockRejectedValueOnce(
      new ServiceApiError(
        JSON.stringify({ error: 'x', code: 'nested-sync-roots', overlap: 'source-inside-dest' }),
        400,
      ),
    );
    await renameAndSave();
    expect(
      await screen.findByText(/Quellordner liegt innerhalb des Zielordners/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Bitte erneut versuchen/i)).not.toBeInTheDocument();
  });

  it('names a loop the service refused', async () => {
    requiresWorkflowApiOverride.value = true;
    mockCreateWorkflow.mockRejectedValueOnce(
      new ServiceApiError(JSON.stringify({ error: 'x', code: 'WORKFLOW_CYCLE' }), 400),
    );
    await renameAndSave();
    await answerDialog(CONVERT_OK());
    expect(await screen.findByText(/Schleife/i)).toBeInTheDocument();
  });

  it('keeps the generic text for an unknown failure', async () => {
    mockUpdateJob.mockRejectedValueOnce(new ServiceApiError('boom', 500));
    await renameAndSave();
    expect(await screen.findByText(/Fehler beim Speichern/i)).toBeInTheDocument();
  });
});

// Review 2026-11-12 (2) #47: "Nichts tun" on a job was saved as NewerWins.
describe('PipelineEditorPage — a conflict choice a job cannot carry out (#47)', () => {
  it('names the reason and saves nothing', async () => {
    compileRefusesConflict.value = 'skip';
    renderWithProviders('job-editor', { jobId: 'job-1' });
    const input = await screen.findByDisplayValue('Test Job');
    fireEvent.change(input, { target: { value: 'Test Job 2' } });
    fireEvent.click(screen.getByRole('button', { name: /Speichern/i }));
    expect(await screen.findByText(/gibt es nur in einem Workflow/i)).toBeInTheDocument();
    expect(mockUpdateJob).not.toHaveBeenCalled();
  });
});

// Review 2026-11-12 (2) #68 / #171: the Delete key removed a node with no
// question, no undo entry and no dirty flag; the question itself kept the
// focus behind it and ignored Escape.
describe('PipelineEditorPage — deleting a node (#68 / #171)', () => {
  const realNodeIds = (): string[] =>
    Array.from(document.querySelectorAll('.react-flow__node'))
      .map((n) => n.getAttribute('data-id') ?? '')
      .filter((id) => !id.startsWith('add-node'));

  async function loadJob(): Promise<string> {
    renderWithProviders('job-editor', { jobId: 'job-1' });
    await screen.findByDisplayValue('Test Job');
    await waitFor(() => expect(realNodeIds().length).toBeGreaterThanOrEqual(2));
    const last = realNodeIds()[realNodeIds().length - 1];
    if (!last) throw new Error('no node');
    return last;
  }

  function selectAndPressDelete(id: string): void {
    const node = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
    if (!node) throw new Error(`node ${id} not rendered`);
    fireEvent.click(node);
    fireEvent.keyDown(document.body, { key: 'Delete', code: 'Delete' });
  }

  it('the Delete key asks first, and the deletion can be undone', async () => {
    const id = await loadJob();
    const before = realNodeIds().length;
    selectAndPressDelete(id);

    const dialog = await screen.findByRole('alertdialog');
    expect(realNodeIds()).toContain(id);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Löschen' }));
    await waitFor(() => expect(realNodeIds()).not.toContain(id));
    // Dirty: the toolbar no longer offers a plain "Schließen".
    expect(screen.queryByRole('button', { name: /^Schließen$/ })).not.toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(realNodeIds()).toHaveLength(before));
  });

  it('cancelling keeps the node and the page clean', async () => {
    const id = await loadJob();
    selectAndPressDelete(id);
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(realNodeIds()).toContain(id);
    expect(screen.getByRole('button', { name: /^Schließen$/ })).toBeInTheDocument();
  });

  it('the question is modal, takes the focus and closes on Escape', async () => {
    const id = await loadJob();
    selectAndPressDelete(id);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Abbrechen' })).toHaveFocus(),
    );
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(realNodeIds()).toContain(id);
  });
});

// Review 2026-11-12 (2) #69: a node's settings could only be opened by mouse.
describe('PipelineEditorPage — a node from the keyboard (#69)', () => {
  it('Enter on a node opens its settings with the focus inside; Escape closes them', async () => {
    renderWithProviders('job-editor', { jobId: 'job-1' });
    await screen.findByDisplayValue('Test Job');
    const node = await waitFor(() => {
      const n = document.querySelector<HTMLElement>('.react-flow__node[data-id="node-0"]');
      if (!n) throw new Error('source node not rendered');
      return n;
    });
    node.focus();
    fireEvent.keyDown(node, { key: 'Enter' });
    const input = await waitFor(() => {
      const i = document.getElementById('cfg-node-0-path');
      if (!i) throw new Error('form not open');
      return i;
    });
    await waitFor(() => expect(input).toHaveFocus());

    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(document.getElementById('cfg-node-0-path')).toBeNull());
    expect(node).toHaveFocus();
  });
});

// Review 2026-11-12 (2) #176: React Flow's own screen-reader texts were English.
describe('PipelineEditorPage — screen-reader texts of the canvas (#176)', () => {
  it('describes the nodes in German', async () => {
    renderWithProviders('job-editor', { jobId: 'job-1' });
    await screen.findByDisplayValue('Test Job');
    const desc = await waitFor(() => {
      const d = document.querySelector('[id^="react-flow__node-desc"]');
      if (!d) throw new Error('no node description');
      return d;
    });
    expect(desc.textContent).toContain('Eingabe öffnet die Einstellungen');
    expect(desc.textContent).not.toMatch(/Press enter/);
  });
});
