// ---------------------------------------------------------------------------
// SyncVault — SimpleJobBuilderPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider, useNavigation } from '../context/NavigationContext.js';
import { SimpleJobBuilderPage } from './SimpleJobBuilderPage.js';
import { buildJobPayload, defaultSimpleForm } from './simple-job-mapping.js';
import { ConflictStrategy, TriggerSchema, WorkflowStepSchema } from '@syncvault/core';
import { axe } from 'jest-axe';

function NavigationSpy() {
  const { currentPage, params } = useNavigation();
  return (
    <>
      <div data-testid="current-page">{currentPage}</div>
      <div data-testid="current-params">{JSON.stringify(params)}</div>
    </>
  );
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

/** Same providers as `Wrapper`, but with route params pre-seeded (e.g. `{ workflowId: 'wf-1' }`). */
function wrapperWithParams(
  initialParams: Record<string, string>,
): ({ children }: { children: ReactNode }) => React.JSX.Element {
  return function ParamWrapper({ children }: { children: ReactNode }) {
    return (
      <I18nextProvider i18n={i18n}>
        <NavigationProvider initialPage="job-editor" initialParams={initialParams}>
          {children}
          <NavigationSpy />
        </NavigationProvider>
      </I18nextProvider>
    );
  };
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

/** Render the builder with route params pre-seeded (editing an existing job/workflow). */
function renderBuilderWithParams(params: Record<string, string>): ReturnType<typeof render> {
  return render(<SimpleJobBuilderPage />, { wrapper: wrapperWithParams(params) });
}

/**
 * Renders `element` inside the standard providers, with a sibling that
 * captures `navigate` so a test can change route params on an
 * already-mounted tree WITHOUT unmounting it — exactly what a deep link
 * (or any other in-app navigation) landing while the user is already
 * editing a different entity does. `SimpleJobBuilderPage` itself carries
 * no `key`, so — unlike going through `App.tsx`, which now keys this page
 * on the edited id (STABILITY fix round 4) — this reproduces the page's
 * own behaviour with no such protection above it, which is what its own
 * internal defenses (Layer 2 in `handleSave`) exist to cover regardless
 * of what any particular parent does.
 */
function renderWithNavigator(
  element: React.JSX.Element,
  initialParams: Record<string, string>,
): { navigate: ReturnType<typeof useNavigation>['navigate'] } {
  let navigateFn: ReturnType<typeof useNavigation>['navigate'] = () => {
    throw new Error('navigate captured before NavTrigger mounted');
  };
  function NavTrigger(): null {
    const { navigate } = useNavigation();
    // Exposing `navigate` to the test is a side effect (mutating a variable
    // outside this component) — belongs in an effect, not the render body,
    // per react-hooks/globals. `navigate` is stable (see NavigationContext's
    // `useCallback`), so this runs exactly once.
    useEffect(() => {
      navigateFn = navigate;
    }, [navigate]);
    return null;
  }
  render(
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage="job-editor" initialParams={initialParams}>
        {element}
        <NavTrigger />
        <NavigationSpy />
      </NavigationProvider>
    </I18nextProvider>,
  );
  return { navigate: (page, params) => navigateFn(page, params) };
}

/**
 * A fetch mock dispatched by `"METHOD url-substring"` → JSON response body.
 * Falls back to a 404 for anything unmatched, so an unexpected extra call
 * fails loudly instead of silently returning stale data.
 */
function fetchRouter(routes: Record<string, unknown>): ReturnType<typeof vi.fn> {
  return vi.fn((url: unknown, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const key = Object.keys(routes).find(
      (k) => k.startsWith(`${method} `) && String(url).includes(k.slice(method.length + 1)),
    );
    const body = key ? routes[key] : { error: `unhandled ${method} ${String(url)}` };
    return Promise.resolve({
      ok: Boolean(key),
      status: key ? 200 : 404,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  });
}

/** A `backup`+`retention` Workflow shape, as `buildJobPayload` would produce and the server
 * would store it — the fixture the round-trip tests read back through `fetchWorkflow`. */
function backupWorkflowFixture(id: string): Record<string, unknown> {
  const built = buildJobPayload({
    ...defaultSimpleForm(),
    name: 'meinesicherung',
    sources: ['C:\\a'],
    destination: 'D:\\Sicherungen',
    mode: 'backup',
    when: 'schedule',
    cron: '0 3 * * *',
    packed: true,
    packFormat: 'zip',
    nameTemplate: 'meinesicherung_%YYYY%MM%DD',
    keepCount: 5,
  });
  if (built.kind !== 'workflow') throw new Error('expected a workflow payload');
  return { id, createdAt: 0, updatedAt: 0, ...built.payload };
}

/** A workflow shape `workflowToSimpleForm` cannot represent: source(s) → copy → destination,
 * no `backup`/`pack` step. Hand-written: the builder itself no longer produces this
 * shape (CORE-7 — multi-source is a Sicherung-only feature). */
function unrepresentableWorkflowFixture(id: string): Record<string, unknown> {
  return {
    id,
    name: 'multi-copy',
    description: '',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    triggers: [{ type: 'manual' }],
    steps: [
      {
        id: 'source-1',
        type: 'source',
        config: { path: 'C:\\a' },
        retryCount: 0,
        retryDelayMs: 5000,
      },
      {
        id: 'source-2',
        type: 'source',
        config: { path: 'C:\\b' },
        retryCount: 0,
        retryDelayMs: 5000,
      },
      { id: 'copy-1', type: 'copy', config: {}, retryCount: 3, retryDelayMs: 5000 },
      {
        id: 'dest-1',
        type: 'destination',
        config: { path: 'D:\\out' },
        retryCount: 0,
        retryDelayMs: 5000,
      },
    ],
    edges: [
      { id: 'e1', from: 'source-1', to: 'copy-1', condition: 'always' },
      { id: 'e2', from: 'source-2', to: 'copy-1', condition: 'always' },
      { id: 'e3', from: 'copy-1', to: 'dest-1', condition: 'always' },
    ],
  };
}

/** A plain single-source local Job as the service stores it. */
function jobFixture(id: string): Record<string, unknown> {
  return {
    id,
    name: 'Docs',
    description: '',
    type: 'backup',
    source: { type: 'local', path: 'C:\\a' },
    destination: { type: 'local', path: 'D:\\b' },
    triggers: [{ type: 'manual' }],
    filters: {},
    options: {
      conflictStrategy: 'newer-wins',
      deleteOrphans: false,
    },
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** A legacy pre-v0.9 zip-mode workflow (`pack` step) carrying a format the current three-member
 * union can't hold — the shape `workflowToSimpleForm`'s legacy branch reads back. */
function legacyPackWorkflowFixture(id: string, format: string): Record<string, unknown> {
  return {
    id,
    name: 'alt',
    description: '',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    triggers: [{ type: 'schedule', cron: '0 2 * * *' }],
    steps: [
      {
        id: 'source-1',
        type: 'source',
        config: { type: 'local', path: 'C:\\a' },
        retryCount: 0,
        retryDelayMs: 5000,
      },
      {
        id: 'pack-1',
        type: 'pack',
        config: { format, outputName: 'alt.zip' },
        retryCount: 3,
        retryDelayMs: 5000,
      },
      {
        id: 'dest-1',
        type: 'destination',
        config: { type: 'local', path: 'D:\\alt' },
        retryCount: 0,
        retryDelayMs: 5000,
      },
    ],
    edges: [
      { id: 'e1', from: 'source-1', to: 'pack-1', condition: 'always' },
      { id: 'e2', from: 'pack-1', to: 'dest-1', condition: 'always' },
    ],
  };
}

describe('SimpleJobBuilderPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Before this existed the builder accepted any folder without a word and the
  // rejection surfaced only in the live log of a run the user thought had
  // worked. The hint has to appear while the job is still being written.
  describe('folder access', () => {
    const ALLOWLIST_ROUTES = {
      'POST /api/settings/allowed-roots/check': { data: { status: 'not-allowed' } },
      'PUT /api/settings/allowed-roots': {},
      'GET /api/settings/allowed-roots': { data: ['C:\\Docs'] },
    };

    // Review 2026-11-12 #0: the folder's drive did not reply (a NAS asleep).
    // Save stops with the next step instead of a generic failure.
    it('stops Save for a folder whose drive does not answer, and says so', async () => {
      const fetchMock = fetchRouter({
        'POST /api/settings/allowed-roots/check': { data: { status: 'unreachable' } },
      });
      vi.stubGlobal('fetch', fetchMock);
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'custom');
      await user.type(screen.getByTestId('simple-name'), 'Praxis');
      fireEvent.change(screen.getByTestId('simple-source-0'), { target: { value: 'D:\\Daten' } });
      fireEvent.change(screen.getByTestId('simple-destination'), {
        target: { value: 'M:\\Sicherung' },
      });
      await user.click(screen.getByTestId('simple-when-manual'));
      await user.click(screen.getByTestId('simple-save'));

      expect(
        (await screen.findAllByText(i18n.t('simpleJob.error.driveUnreachable'))).length,
      ).toBeGreaterThan(0);
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url).includes('/api/jobs') &&
            (init as RequestInit | undefined)?.method === 'POST',
        ),
      ).toBe(false);
    });

    it('warns about a destination outside the allowlist', async () => {
      vi.stubGlobal('fetch', fetchRouter(ALLOWLIST_ROUTES));
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'custom');

      fireEvent.change(screen.getByTestId('simple-destination'), {
        target: { value: 'E:\\T2medBackup' },
      });

      expect(await screen.findByTestId('folder-access-notice')).toBeInTheDocument();
    });

    it('warns about a source outside the allowlist', async () => {
      vi.stubGlobal('fetch', fetchRouter(ALLOWLIST_ROUTES));
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'custom');

      fireEvent.change(screen.getByTestId('simple-source-0'), {
        target: { value: 'E:\\Praxisdaten' },
      });

      expect(await screen.findByTestId('folder-access-notice')).toBeInTheDocument();
    });

    it('grants access to the destination from the form, keeping the existing roots', async () => {
      const fetchMock = fetchRouter(ALLOWLIST_ROUTES);
      vi.stubGlobal('fetch', fetchMock);
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'custom');

      fireEvent.change(screen.getByTestId('simple-destination'), {
        target: { value: 'E:\\T2medBackup' },
      });
      fireEvent.click(await screen.findByTestId('folder-access-grant'));

      await waitFor(() => {
        const put = fetchMock.mock.calls.find(
          (call) => (call[1] as RequestInit | undefined)?.method === 'PUT',
        );
        expect(put).toBeDefined();
        const body = (put![1] as RequestInit).body as string;
        expect(JSON.parse(body)).toEqual({
          roots: ['C:\\Docs', 'E:\\T2medBackup'],
        });
      });
    });

    // Picking the folder in the dialog IS the consent: a second "grant" click
    // was the step the user did not know they still owed, and the backup then
    // failed at night with PATH_NOT_ALLOWED.
    it('grants a destination picked in the folder dialog without a further click', async () => {
      const fetchMock = fetchRouter(ALLOWLIST_ROUTES);
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('syncvault', {
        dialog: { openDirectory: vi.fn().mockResolvedValue('E:\\T2medBackup') },
      });
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'custom');

      fireEvent.click(screen.getByTestId('simple-browse-destination'));

      await waitFor(() => {
        const put = fetchMock.mock.calls.find(
          (call) => (call[1] as RequestInit | undefined)?.method === 'PUT',
        );
        expect(put).toBeDefined();
        expect(JSON.parse((put![1] as RequestInit).body as string)).toEqual({
          roots: ['C:\\Docs', 'E:\\T2medBackup'],
        });
      });
    });

    it('grants a source picked in the folder dialog without a further click', async () => {
      const fetchMock = fetchRouter(ALLOWLIST_ROUTES);
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('syncvault', {
        dialog: { openDirectory: vi.fn().mockResolvedValue('D:\\Praxisdaten') },
      });
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'custom');

      fireEvent.click(screen.getByTestId('simple-browse-source-0'));

      await waitFor(() => {
        const put = fetchMock.mock.calls.find(
          (call) => (call[1] as RequestInit | undefined)?.method === 'PUT',
        );
        expect(put).toBeDefined();
        expect(JSON.parse((put![1] as RequestInit).body as string)).toEqual({
          roots: ['C:\\Docs', 'D:\\Praxisdaten'],
        });
      });
    });

    it('never grants a typed folder on its own', async () => {
      const fetchMock = fetchRouter(ALLOWLIST_ROUTES);
      vi.stubGlobal('fetch', fetchMock);
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'custom');

      fireEvent.change(screen.getByTestId('simple-destination'), {
        target: { value: 'E:\\T2medBackup' },
      });

      expect(await screen.findByTestId('folder-access-grant')).toBeInTheDocument();
      expect(
        fetchMock.mock.calls.some((call) => (call[1] as RequestInit | undefined)?.method === 'PUT'),
      ).toBe(false);
    });

    it('says nothing while no folder has been chosen', async () => {
      vi.stubGlobal('fetch', fetchRouter(ALLOWLIST_ROUTES));
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'custom');

      await waitFor(() =>
        expect(screen.queryByTestId('folder-access-notice')).not.toBeInTheDocument(),
      );
    });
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
    expect(await screen.findByText('Bitte geben Sie dem Job einen Namen.')).toBeInTheDocument();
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

  // Review C1/D1: "Automatisch" was the default, and on a share folder the
  // job was saved and never ran (no watcher is ever put on a share). The
  // option stays visible but disabled, with the reason, and the form switches
  // to the schedule — the builder's own default time, not one picked silently.
  it('a share source disables "Automatisch", says why and switches to the schedule', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    );
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    expect(screen.getByTestId('simple-when-auto')).toBeChecked();

    fireEvent.change(screen.getByTestId('simple-source-0'), {
      target: { value: '\\\\nas\\daten' },
    });

    const auto = screen.getByTestId('simple-when-auto');
    await waitFor(() => expect(auto).toBeDisabled());
    expect(screen.getByTestId('simple-when-schedule')).toBeChecked();
    expect(screen.getByTestId('simple-when-share-hint')).toHaveTextContent(/Netzwerkfreigabe/);
    expect(auto).toHaveAttribute('aria-describedby', 'simple-when-share-hint');

    // Back to a local folder: the automatic choice comes back.
    fireEvent.change(screen.getByTestId('simple-source-0'), { target: { value: 'C:\\daten' } });
    await waitFor(() => expect(screen.getByTestId('simple-when-auto')).toBeChecked());
    expect(screen.getByTestId('simple-when-auto')).not.toBeDisabled();
  });

  // Review 2026-10-04 (ENG-1): the service refuses a job whose source lies
  // inside its destination (a mirror deleted the source as an "orphan"). The
  // user must learn WHY, not read "Speichern fehlgeschlagen".
  // Review 2026-11-12 #119: the typed folders do not nest (the service saw a
  // link the renderer cannot) — the answer belongs at the destination field,
  // in sync wording, not in the footer as "Sicherung" text.
  it.each([
    ['source-inside-dest', /Quellordner liegt innerhalb des Zielordners/],
    ['dest-inside-source', /Das Ziel liegt im Quellordner/],
    ['same', /nicht identisch/],
  ])('explains a refused %s overlap instead of a generic save error', async (overlap, text) => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/jobs') && init?.method === 'POST') {
        const body = JSON.stringify({ error: 'x', code: 'nested-sync-roots', overlap });
        return Promise.resolve({
          ok: false,
          status: 400,
          text: () => Promise.resolve(body),
          json: () => Promise.resolve(JSON.parse(body)),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();

    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Backup');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\Daten\\Docs');
    await user.type(screen.getByTestId('simple-destination'), 'E:\\Link');
    await user.click(screen.getByTestId('simple-when-manual'));
    await user.click(screen.getByTestId('simple-save'));

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText('Speichern fehlgeschlagen. Bitte erneut versuchen.')).toBeNull();
    const dest = screen.getByTestId('simple-destination');
    expect(dest).toHaveAttribute('aria-invalid', 'true');
    expect(dest).toHaveAccessibleDescription(text);
    expect(dest).not.toHaveAccessibleDescription(/Sicherung/);
    await waitFor(() => expect(dest).toHaveFocus());
    expect(screen.getByTestId('current-page')).not.toHaveTextContent(/^jobs$/);
  });

  // Review 2026-11-12 #119: a nested mirror is refused at the field, before
  // the deletion question and without a request.
  it('refuses a mirror into its own source before asking about deletions', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();

    await gotoForm(user, 'mirror');
    await user.type(screen.getByTestId('simple-name'), 'Spiegel');
    await user.type(screen.getByTestId('simple-source-0'), 'D:\\Daten');
    await user.type(screen.getByTestId('simple-destination'), 'D:\\Daten\\Spiegel');
    await user.click(screen.getByTestId('simple-when-manual'));
    await user.click(screen.getByTestId('simple-save'));

    const dest = screen.getByTestId('simple-destination');
    await waitFor(() => expect(dest).toHaveFocus());
    expect(dest).toHaveAttribute('aria-invalid', 'true');
    expect(dest).toHaveAccessibleDescription(i18n.t('simpleJob.error.syncDestInsideSource'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(lastPostBody(fetchMock, '/api/jobs')).toBeUndefined();
  });

  it('navigates to jobs when cancel is clicked', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.click(screen.getByTestId('simple-cancel'));
    expect(screen.getByTestId('current-page')).toHaveTextContent('jobs');
  });
});

// Review 2026-11-12 #78: the notices know a source from a destination.
describe('Folder notices per role', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('warns about a missing source, not about a missing destination', async () => {
    vi.stubGlobal(
      'fetch',
      fetchRouter({
        'POST /api/settings/allowed-roots/check': {
          data: { status: 'allowed', access: 'missing' },
        },
      }),
    );
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    fireEvent.change(screen.getByTestId('simple-source-0'), {
      target: { value: 'D:\\Praxsidaten' },
    });
    fireEvent.change(screen.getByTestId('simple-destination'), { target: { value: 'E:\\Neu' } });

    expect(await screen.findByText(/existiert nicht/)).toBeInTheDocument();
    expect(screen.getAllByTestId('folder-access-notice')).toHaveLength(1);
  });
});

// Review 2026-11-12 #79: while the app was not paired (or the service still
// starting), Save failed with a generic error; now it waits, and says why.
describe('Save while the service is not usable yet', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('disables Save with an explanation while pairing is needed, keeping the input', async () => {
    vi.stubGlobal('syncvault', {
      service: { getLink: vi.fn().mockResolvedValue('needs-pairing') },
    });
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Bleibt');

    const save = screen.getByTestId('simple-save');
    await waitFor(() => expect(save).toBeDisabled());
    const reasonId = save.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(reasonId)).toHaveTextContent(/Dienst verbunden/);
    expect(screen.getByTestId('simple-name')).toHaveValue('Bleibt');
  });

  it('keeps Save enabled in the desktop app’s own mode', async () => {
    vi.stubGlobal('syncvault', {
      service: { getLink: vi.fn().mockResolvedValue('embedded') },
    });
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await waitFor(() => expect(screen.getByTestId('simple-save')).toBeEnabled());
    expect(screen.getByTestId('simple-save')).not.toHaveAttribute('aria-describedby');
  });
});

// Review 2026-11-12 #31: Cancel and the sidebar dropped a half-filled form
// without a question.
describe('Leaving with unsaved input', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Review 2026-11-12 #35: SyncVault's own dialog, never window.confirm.
  async function answer(user: ReturnType<typeof userEvent.setup>, label: string): Promise<void> {
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: label }));
  }

  it('asks before Cancel drops typed input, and stays when declined', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Halb fertig');
    await user.click(screen.getByTestId('simple-cancel'));

    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      i18n.t('simpleJob.discardConfirm'),
    );
    await answer(user, i18n.t('common.cancel'));
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByTestId('current-page')).toHaveTextContent('job-editor');
    expect(screen.getByTestId('simple-name')).toHaveValue('Halb fertig');
    // The focus is back on the button that asked, and the field still types.
    expect(screen.getByTestId('simple-cancel')).toHaveFocus();
    await user.type(screen.getByTestId('simple-name'), '!');
    expect(screen.getByTestId('simple-name')).toHaveValue('Halb fertig!');
  });

  it('leaves when the user agrees', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Weg damit');
    await user.click(screen.getByTestId('simple-cancel'));
    await answer(user, i18n.t('nav.leaveConfirmOk'));
    expect(screen.getByTestId('current-page')).toHaveTextContent('jobs');
  });

  it('does not ask for an untouched form', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.click(screen.getByTestId('simple-cancel'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('current-page')).toHaveTextContent('jobs');
  });

  it('asks before a navigation from outside the builder (sidebar, deep link)', async () => {
    const user = userEvent.setup();
    const { navigate } = renderWithNavigator(<SimpleJobBuilderPage />, {});
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Halb fertig');
    act(() => navigate('dashboard'));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(screen.getByTestId('current-page')).toHaveTextContent('job-editor');
    expect(screen.getByTestId('simple-name')).toHaveValue('Halb fertig');
  });

  it('does not ask after a successful save', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) }),
    );
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Backup');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\a');
    await user.type(screen.getByTestId('simple-destination'), 'D:\\b');
    await user.click(screen.getByTestId('simple-when-manual'));
    await user.click(screen.getByTestId('simple-save'));
    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('asks only once when switching to the advanced editor', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'x');
    await user.click(screen.getByTestId('simple-advanced-link'));

    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      i18n.t('simpleJob.advancedEditorConfirm'),
    );
    await answer(user, i18n.t('simpleJob.advancedEditorOk'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByTestId('current-params')).toHaveTextContent('"advanced":"1"');
  });

  it('stays in the form when the switch to the advanced editor is cancelled', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'x');
    await user.click(screen.getByTestId('simple-advanced-link'));
    await answer(user, i18n.t('common.cancel'));
    expect(screen.getByTestId('current-params')).not.toHaveTextContent('advanced');
    expect(screen.getByTestId('simple-name')).toHaveValue('x');
  });
});

// Review 2026-11-12 #32 / #52 / #75: Save never asked about the folders. A
// typed folder outside the allowlist, a Save quicker than the picked folder's
// auto-grant, or a share all produced a job that failed every run — or a
// "Bitte erneut versuchen" that no retry could fix.
describe('Save checks the folders first', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** check answers per path; PUT flips a path to allowed. */
  function folderFetch(
    verdicts: Record<string, Record<string, unknown>>,
    roots: string[] = ['C:\\Docs'],
  ): ReturnType<typeof vi.fn> {
    const granted = new Set<string>();
    const bodyOf = (init?: RequestInit): string =>
      typeof init?.body === 'string' ? init.body : '{}';
    return vi.fn((url: unknown, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const reply = (status: number, body: unknown) =>
        Promise.resolve({
          ok: status < 400,
          status,
          json: () => Promise.resolve(body),
          text: () => Promise.resolve(JSON.stringify(body)),
        });
      if (u.includes('/allowed-roots/check')) {
        const p = (JSON.parse(bodyOf(init)) as { path: string }).path;
        const v = granted.has(p) ? { status: 'allowed', access: 'ok' } : (verdicts[p] ?? {});
        return reply(200, { data: v });
      }
      if (u.includes('/allowed-roots') && method === 'PUT') {
        for (const r of (JSON.parse(bodyOf(init)) as { roots: string[] }).roots) {
          granted.add(r);
        }
        return reply(204, {});
      }
      if (u.includes('/allowed-roots')) return reply(200, { data: roots });
      if (method === 'POST' && u.endsWith('/api/jobs'))
        return reply(200, { data: { id: 'j-new' } });
      return reply(404, { error: 'unhandled' });
    });
  }

  const posted = (fetchMock: ReturnType<typeof vi.fn>, part: string): number =>
    fetchMock.mock.calls.filter(
      (c) => (c[1]?.method ?? 'GET') === 'POST' && String(c[0]).endsWith(part),
    ).length;

  async function fillTyped(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Docs');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\Docs');
    await user.type(screen.getByTestId('simple-destination'), 'E:\\Ziel');
    await user.click(screen.getByTestId('simple-when-manual'));
  }

  it('does not save while a typed folder is outside the allowlist, and says what to do', async () => {
    const fetchMock = folderFetch({
      'C:\\Docs': { status: 'allowed', access: 'ok' },
      'E:\\Ziel': { status: 'not-allowed', access: 'ok' },
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await fillTyped(user);
    await user.click(screen.getByTestId('simple-save'));

    expect(await screen.findByText(/speichern Sie dann erneut/)).toBeInTheDocument();
    expect(screen.getByTestId('simple-destination')).toHaveAttribute('aria-invalid', 'true');
    expect(posted(fetchMock, '/api/jobs')).toBe(0);
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'PUT')).toBe(false);
    expect(screen.getByTestId('current-page')).toHaveTextContent('job-editor');
  });

  // Review: the notice offers no grant button for a missing folder, so the
  // save error must not point to „Ordner freigeben“ either — it names the
  // same reason as the notice.
  it("a typed missing source outside the allowlist is refused with the notice's reason", async () => {
    const fetchMock = folderFetch({
      'C:\\Docs': { status: 'not-allowed', access: 'missing' },
      'E:\\Ziel': { status: 'allowed', access: 'ok' },
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await fillTyped(user);
    await user.click(screen.getByTestId('simple-save'));

    expect((await screen.findAllByText(/Dieser Ordner existiert nicht/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/speichern Sie dann erneut/)).toBeNull();
    expect(posted(fetchMock, '/api/jobs')).toBe(0);
  });

  it('does not save a network folder and names the way out', async () => {
    const fetchMock = folderFetch({
      'C:\\Docs': { status: 'allowed', access: 'ok' },
      'E:\\Ziel': { status: 'denied', reason: 'network-path' },
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await fillTyped(user);
    await user.click(screen.getByTestId('simple-save'));

    expect(await screen.findByText(/im System einbinden/)).toBeInTheDocument();
    expect(posted(fetchMock, '/api/jobs')).toBe(0);
    expect(screen.queryByText('Speichern fehlgeschlagen. Bitte erneut versuchen.')).toBeNull();
  });

  it('grants a picked folder at save time when its notice has not done so yet', async () => {
    const fetchMock = folderFetch({
      'C:\\Docs': { status: 'allowed', access: 'ok' },
      'E:\\Pick': { status: 'not-allowed', access: 'ok' },
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('syncvault', { dialog: { openDirectory: async () => 'E:\\Pick' } });
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Docs');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\Docs');
    await user.click(screen.getByTestId('simple-when-manual'));
    await user.click(screen.getByTestId('simple-browse-destination'));
    // At once — well inside the notice's 400 ms debounce.
    await user.click(screen.getByTestId('simple-save'));

    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    const methods = fetchMock.mock.calls.map((c) => `${c[1]?.method ?? 'GET'} ${String(c[0])}`);
    const put = methods.findIndex((m) => m.startsWith('PUT') && m.includes('/allowed-roots'));
    const create = methods.findIndex((m) => m.startsWith('POST') && m.endsWith('/api/jobs'));
    expect(put).toBeGreaterThanOrEqual(0);
    expect(put).toBeLessThan(create);
    const putCall = fetchMock.mock.calls[put];
    expect(JSON.parse(String(putCall?.[1]?.body))).toEqual({ roots: ['C:\\Docs', 'E:\\Pick'] });
  });

  it('saves when the check itself is unavailable — the engine still enforces the policy', async () => {
    const fetchMock = folderFetch({});
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await fillTyped(user);
    await user.click(screen.getByTestId('simple-save'));
    await waitFor(() => expect(posted(fetchMock, '/api/jobs')).toBe(1));
  });

  it('explains a save the service refused for a folder path instead of "try again"', async () => {
    const fetchMock = vi.fn((url: unknown, init?: RequestInit) => {
      if (String(url).endsWith('/api/jobs') && init?.method === 'POST') {
        const body = JSON.stringify({
          error: 'Validation failed',
          details: [{ path: ['destination', 'path'], message: 'x' }],
        });
        return Promise.resolve({
          ok: false,
          status: 400,
          text: () => Promise.resolve(body),
          json: () => Promise.resolve(JSON.parse(body)),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await fillTyped(user);
    await user.click(screen.getByTestId('simple-save'));

    expect(await screen.findByText(/Systemordner sind gesperrt/)).toBeInTheDocument();
    expect(screen.queryByText('Speichern fehlgeschlagen. Bitte erneut versuchen.')).toBeNull();
  });

  it('a server error still says to try again', async () => {
    const fetchMock = vi.fn((url: unknown, init?: RequestInit) => {
      if (String(url).endsWith('/api/jobs') && init?.method === 'POST') {
        return Promise.resolve({
          ok: false,
          status: 500,
          text: () => Promise.resolve('{"error":"Internal server error"}'),
          json: () => Promise.resolve({ error: 'Internal server error' }),
        });
      }
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await fillTyped(user);
    await user.click(screen.getByTestId('simple-save'));
    expect(
      await screen.findByText('Speichern fehlgeschlagen. Bitte erneut versuchen.'),
    ).toBeInTheDocument();
  });
});

// Review 2026-11-12 #5: the field was re-rendered from the parsed list on every
// keystroke, so a typed comma or trailing space vanished at once and
// `*.tmp, node_modules` became the single pattern `*.tmpnode_modules`.
describe('Filter pattern fields', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function okFetch(): ReturnType<typeof vi.fn> {
    return vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ id: 'x-1' }),
    });
  }

  it('lets the user type a comma-separated exclude list, and saves it as a list', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Docs');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\a');
    await user.type(screen.getByTestId('simple-destination'), 'D:\\b');
    await user.click(screen.getByTestId('simple-when-manual'));

    const exclude = screen.getByLabelText(i18n.t('simpleJob.filterExclude'));
    await user.type(exclude, '*.tmp, node_modules');
    expect(exclude).toHaveValue('*.tmp, node_modules');

    await user.click(screen.getByTestId('simple-save'));
    await waitFor(() => {
      expect(lastPostBody(fetchMock, '/api/jobs')).toMatchObject({
        filters: { exclude: ['*.tmp', 'node_modules'] },
      });
    });
  });

  it('a Sicherung gets the typed include list in its filter step', async () => {
    const fetchMock = okFetch();
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'backup');
    await user.type(screen.getByTestId('simple-name'), 'Docs');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\a');
    await user.type(screen.getByTestId('simple-destination'), 'D:\\b');

    const include = screen.getByLabelText(i18n.t('simpleJob.filterInclude'));
    await user.type(include, '*.docx, *.xlsx');
    expect(include).toHaveValue('*.docx, *.xlsx');

    await user.click(screen.getByTestId('simple-save'));
    await waitFor(() => {
      const body = lastPostBody(fetchMock, '/api/workflows') as {
        steps: Array<{ type: string; config: Record<string, unknown> }>;
      };
      expect(body.steps.find((st) => st.type === 'filter')?.config['include']).toBe(
        '*.docx,*.xlsx',
      );
    });
  });

  it('shows the stored patterns of a job opened for editing', async () => {
    vi.stubGlobal(
      'fetch',
      fetchRouter({
        'GET /api/jobs/j-f': { ...jobFixture('j-f'), filters: { exclude: ['a', 'b'] } },
      }),
    );
    renderBuilderWithParams({ jobId: 'j-f' });
    await screen.findByTestId('simple-source-0');
    expect(screen.getByLabelText(i18n.t('simpleJob.filterExclude'))).toHaveValue('a, b');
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

  // Review 2026-11-12 #84: a name with a colon made a pattern the save refused.
  it('fills the pattern with a name a file can carry, and saves', async () => {
    vi.stubGlobal(
      'fetch',
      fetchRouter({
        'POST /api/settings/allowed-roots/check': { data: { status: 'allowed', access: 'ok' } },
        'GET /api/backup/capabilities': { data: { sevenZip: true } },
        'POST /api/workflows': { data: { id: 'wf-new' } },
      }),
    );
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    await user.type(screen.getByTestId('simple-name'), 'Praxis: täglich');
    expect(screen.getByTestId('simple-name-template')).toHaveValue('Praxis_ täglich_%YYYY%MM%DD');

    await user.type(screen.getByTestId('simple-source-0'), 'C:\\Daten');
    await user.type(screen.getByTestId('simple-destination'), 'E:\\Sicherung');
    await user.click(screen.getByTestId('simple-save'));

    expect(screen.queryByTestId('simple-error-nameTemplate')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
  });

  it('gives every new control an accessible name', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    for (const id of ['simple-backup-format', 'simple-name-template', 'simple-keep-count']) {
      expect(screen.getByTestId(id)).toHaveAccessibleName();
    }
  });

  // Field feedback 2026-12 (WP6): "keep all" filled a NAS within a week.
  it('warns when every backup is kept and offers the default in one click', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await pickBackupMode(user);
    expect(screen.queryByTestId('simple-unbounded-warning')).toBeNull();
    await user.clear(screen.getByTestId('simple-keep-count'));
    await user.type(screen.getByTestId('simple-keep-count'), '0');
    expect(screen.getByTestId('simple-unbounded-warning')).toHaveTextContent(
      i18n.t('retention.unboundedWarning'),
    );
    await user.click(screen.getByTestId('simple-limit-backups'));
    expect(screen.getByTestId('simple-keep-count')).toHaveValue(3);
    expect(screen.queryByTestId('simple-unbounded-warning')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Editing an existing Sicherung (workflow-backed) job — the round-trip this
// builder's whole promise depends on: a job created here must be editable
// here again, not only in the advanced pipeline editor.
// ---------------------------------------------------------------------------
describe('Editing an existing Sicherung workflow', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // STABILITY fix round 3: a failed load used to leave `isEditing`/`workflowId`
  // set while silently presenting the default blank form as if it were a
  // fresh new job — filling that in and saving would create a new entity
  // and then unconditionally delete the original by id, without that
  // original ever having been fetched, shown, or confirmed. The two
  // assertions below are the two independent guarantees that close it: the
  // UI never offers that blank form (no name/source/save controls reach
  // the screen), and — the stronger, network-level check — nothing but the
  // one failed GET is ever sent, so there is no path left by which a save
  // could fire a create *or* a delete.
  it('shows an error state instead of a blank editable form when loading fails, and issues no mutating request', async () => {
    // No route registered for GET /api/workflows/wf-err — fetchRouter's 404
    // fallback reproduces exactly what a "not found" or "service down"
    // response looks like to `fetchWorkflow`/`request()` in production.
    const fetchMock = fetchRouter({});
    vi.stubGlobal('fetch', fetchMock);
    renderBuilderWithParams({ workflowId: 'wf-err' });

    expect(await screen.findByTestId('simple-load-error')).toBeInTheDocument();
    expect(screen.queryByTestId('simple-name')).not.toBeInTheDocument();
    expect(screen.queryByTestId('simple-source-0')).not.toBeInTheDocument();
    expect(screen.queryByTestId('simple-save')).not.toBeInTheDocument();

    // Scoped to the entity endpoints on purpose. The folder-access hint POSTs
    // to `/allowed-roots/check`, which reads a verdict and writes nothing —
    // counting it here would make this guard fail for an unrelated reason
    // while still not proving what it is meant to prove.
    const mutatingCalls = fetchMock.mock.calls.filter(
      (c) =>
        (c[1]?.method ?? 'GET') !== 'GET' &&
        (String(c[0]).includes('/api/jobs') || String(c[0]).includes('/api/workflows')),
    );
    expect(mutatingCalls).toHaveLength(0);
  });

  it('offers include/exclude in Sicherung mode but hides the two inapplicable controls', async () => {
    // The "Erweiterte Optionen" block used to render whole for a Sicherung and
    // then have every one of its settings thrown away by `buildJobPayload`.
    // include/exclude now compile to a real `filter` step; the other two
    // cannot apply to a backup at all, so they are not offered:
    //   - hidden files: a Sicherung always contains them,
    //   - conflict strategy: a Sicherung writes a NEW dated artifact and
    //     never overwrites, so there is no conflict to resolve.
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'backup');

    expect(screen.getByLabelText(i18n.t('simpleJob.filterInclude'))).toBeInTheDocument();
    expect(screen.getByLabelText(i18n.t('simpleJob.filterExclude'))).toBeInTheDocument();
    expect(screen.queryByLabelText(i18n.t('simpleJob.conflict'))).not.toBeInTheDocument();
    expect(screen.queryByText(i18n.t('simpleJob.skipDotFiles'))).not.toBeInTheDocument();
    expect(screen.getByText(i18n.t('simpleJob.backupFilterHint'))).toBeInTheDocument();
  });

  it('keeps the dot-files control for a non-backup mode, where it applies', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'copy-change');

    expect(screen.getByText(i18n.t('simpleJob.skipDotFiles'))).toBeInTheDocument();
  });

  // Review 2026-11-12 #50: the option says what it does — it leaves out
  // names starting with a dot, not what Windows calls hidden — and a new
  // copy job no longer leaves them out. A mirror does (NAS metadata).
  describe('names starting with a dot (#50)', () => {
    const skipBox = (): HTMLElement =>
      screen.getByRole('checkbox', { name: i18n.t('simpleJob.skipDotFiles') });

    it('names dot-files, not Windows hidden files, in German', () => {
      expect(i18n.t('simpleJob.skipDotFiles')).toMatch(/Punkt/);
      expect(i18n.t('simpleJob.skipDotFiles')).not.toMatch(/[Vv]ersteckt/);
    });

    it('a new copy job copies them; a switch to mirror or two-way leaves them out, and back', async () => {
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'copy-change');
      expect(skipBox()).not.toBeChecked();
      expect(screen.getByText(i18n.t('simpleJob.skipDotFilesHint'))).toBeInTheDocument();
      await user.click(screen.getByTestId('simple-mode-mirror'));
      expect(skipBox()).toBeChecked();
      // Two-way copies destination-only NAS metadata (.snapshot, .@__thumb)
      // back into the source: it skips dot names by default too.
      await user.click(screen.getByTestId('simple-mode-two-way'));
      expect(skipBox()).toBeChecked();
      await user.click(screen.getByTestId('simple-mode-copy'));
      expect(skipBox()).not.toBeChecked();
    });

    it("a mode switch keeps the user's own choice", async () => {
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'copy-change');
      await user.click(skipBox());
      expect(skipBox()).toBeChecked();
      await user.click(screen.getByTestId('simple-mode-two-way'));
      expect(skipBox()).toBeChecked();
    });
  });

  // Review 2026-11-12 #162: "Manuell entscheiden" promised a decision step
  // that does not exist, and the select was offered for Kopieren / Spiegeln,
  // where the source always wins and the setting is ignored.
  it.each(['copy', 'mirror'] as const)(
    'offers no conflict setting for %s, where the source always wins',
    async (mode) => {
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user);
      await user.click(screen.getByTestId(`simple-mode-${mode}`));
      expect(screen.queryByLabelText(i18n.t('simpleJob.conflict'))).not.toBeInTheDocument();
    },
  );

  // Review 2026-11-12 (2) #48: say instead that the source always wins.
  it.each(['copy', 'mirror'] as const)(
    'says for %s that the source wins and where an overwritten file is kept',
    async (mode) => {
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user);
      await user.click(screen.getByTestId(`simple-mode-${mode}`));
      expect(screen.getByTestId('simple-conflict-oneway-hint')).toHaveTextContent(
        /Wiederherstellen/,
      );
    },
  );

  it.each(['two-way', 'backup'] as const)('shows no source-wins hint for %s', async (mode) => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user);
    await user.click(screen.getByTestId(`simple-mode-${mode}`));
    expect(screen.queryByTestId('simple-conflict-oneway-hint')).not.toBeInTheDocument();
  });

  it('says what "leave both untouched" does in a two-way job, linked to the select', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user);
    await user.click(screen.getByTestId('simple-mode-two-way'));
    const select = screen.getByLabelText(i18n.t('simpleJob.conflict'));
    expect(screen.queryByText(i18n.t('simpleJob.conflictManualHint'))).not.toBeInTheDocument();

    await user.selectOptions(select, ConflictStrategy.Manual);

    const hint = screen.getByText(i18n.t('simpleJob.conflictManualHint'));
    expect(select).toHaveAttribute('aria-describedby', hint.id);
    expect(
      screen.getByRole('option', { name: i18n.t('simpleJob.conflictManual') }),
    ).toBeInTheDocument();
  });

  it('states the ZIP size limit next to the format picker, before it can be hit', async () => {
    // The ZIP writer streams, but the classic format caps files and archive at
    // 4 GB and the entry count at 65,535. Saying so only in the error message
    // would make the choice a trap; the hint is permanent and wired to the
    // select via aria-describedby.
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'backup');

    const hint = screen.getByText(i18n.t('simpleJob.formatZipLimitHint'));
    expect(hint).toBeInTheDocument();
    // Streamed now: no "in memory" / "1 GB" claim any more.
    expect(hint.textContent).toMatch(/4 GB/);
    expect(hint.textContent).toMatch(/65\.535/);
    expect(hint.textContent).not.toMatch(/1,0 GB|Arbeitsspeicher/);
    expect(screen.getByTestId('simple-backup-format').getAttribute('aria-describedby')).toContain(
      hint.id,
    );
  });

  it('reopening a stored Sicherung populates every field: sources, destination, format, name template, keep count, schedule', async () => {
    const fetchMock = fetchRouter({
      'GET /api/workflows/wf-1': backupWorkflowFixture('wf-1'),
    });
    vi.stubGlobal('fetch', fetchMock);
    renderBuilderWithParams({ workflowId: 'wf-1' });

    expect(await screen.findByTestId('simple-source-0')).toHaveValue('C:\\a');
    expect(screen.getByTestId('simple-destination')).toHaveValue('D:\\Sicherungen');
    expect(screen.getByTestId('simple-mode-backup')).toBeChecked();
    expect(screen.getByTestId('simple-backup-format')).toHaveValue('zip');
    expect(screen.getByTestId('simple-name-template')).toHaveValue('meinesicherung_%YYYY%MM%DD');
    expect(screen.getByTestId('simple-keep-count')).toHaveValue(5);
    expect(screen.getByTestId('simple-when-schedule')).toBeChecked();
  });

  it('saving a reopened Sicherung updates it (PATCH), not a second workflow (POST)', async () => {
    const fetchMock = fetchRouter({
      'GET /api/workflows/wf-1': backupWorkflowFixture('wf-1'),
      'PATCH /api/workflows/wf-1': { id: 'wf-1' },
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ workflowId: 'wf-1' });

    await screen.findByTestId('simple-source-0');
    await user.clear(screen.getByTestId('simple-keep-count'));
    await user.type(screen.getByTestId('simple-keep-count'), '9');
    await user.click(screen.getByTestId('simple-save'));

    await waitFor(() => {
      const patchCalls = fetchMock.mock.calls.filter(
        (c) => String(c[0]).includes('/api/workflows/wf-1') && c[1]?.method === 'PATCH',
      );
      expect(patchCalls.length).toBeGreaterThan(0);
      // Test-only cast: `JSON.parse` returns `any`, and this is just the
      // request body this same test's own `handleSave` call produced —
      // shaped exactly like `CreateWorkflowPayload`'s `steps`, not
      // untrusted external input.
      const body = JSON.parse(String(patchCalls[patchCalls.length - 1]?.[1]?.body)) as {
        steps: Array<{ id: string; config: Record<string, unknown> }>;
      };
      const retention = body.steps.find((s) => s.id === 'retention-1');
      expect(retention?.config['keepCount']).toBe(9);
    });
    const postToWorkflows = fetchMock.mock.calls.some(
      (c) => String(c[0]).endsWith('/api/workflows') && c[1]?.method === 'POST',
    );
    expect(postToWorkflows).toBe(false);
    expect(screen.getByTestId('current-page')).toHaveTextContent('jobs');
  });

  it('falls back to the advanced editor for a workflow the simple form cannot represent', async () => {
    const fetchMock = fetchRouter({
      'GET /api/workflows/wf-2': unrepresentableWorkflowFixture('wf-2'),
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ workflowId: 'wf-2' });

    expect(await screen.findByText(/erweiterte Konfiguration/)).toBeInTheDocument();
    expect(screen.queryByTestId('simple-name')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Erweiterten Editor/i }));

    // The hand-off must carry the workflow id along — otherwise the
    // advanced editor would open blank instead of showing this workflow.
    // Test-only cast: `JSON.parse` returns `any`; `NavigationSpy` above
    // serialises `useNavigation().params`, which is itself typed as
    // `Record<string, string>` (see `NavigationContext.tsx`) — this is
    // that same shape coming back through a `textContent` round-trip, not
    // untrusted external input.
    const params = JSON.parse(screen.getByTestId('current-params').textContent ?? '{}') as Record<
      string,
      string
    >;
    expect(params['workflowId']).toBe('wf-2');
    expect(params['advanced']).toBe('1');
  });

  // Review 2026-11-12 #30: saving a pre-0.9 `pack` Sicherung here turned one
  // archive replaced on every run into a new archive per run, never pruned.
  it('hands a legacy pack Sicherung to the advanced editor instead of converting it on save', async () => {
    const fetchMock = fetchRouter({
      'GET /api/workflows/wf-3': legacyPackWorkflowFixture('wf-3', 'zip'),
    });
    vi.stubGlobal('fetch', fetchMock);
    renderBuilderWithParams({ workflowId: 'wf-3' });

    expect(await screen.findByText(/erweiterte Konfiguration/)).toBeInTheDocument();
    expect(screen.queryByTestId('simple-save')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.every((c) => (c[1]?.method ?? 'GET') === 'GET')).toBe(true);
  });

  // STABILITY fix round 4: `App.tsx` now keys this page on the edited id,
  // so a real deep link landing mid-edit always remounts it (see
  // App.spec.tsx for that regression test). This test reproduces the
  // race directly at THIS component's own level, with no such key above
  // it — i.e. the worst case, the same shape as before the key fix — to
  // give `handleSave`'s Layer 2 guard (`isEditing && !loadedOk`) its own
  // dedicated, deterministic coverage. Round 3 already noted this guard
  // was unreachable through any UI path the tests could construct; this
  // is that path.
  it('refuses to save when the edited id changes without a remount, before the new id has finished loading', async () => {
    // wf-b's GET is deliberately never resolved — freezing it here is what
    // makes the exposed window observable on demand instead of racing
    // real microtask timing.
    // Boxed so TS does not narrow the callback-assigned binding to `null`.
    const pending: { resolveB: ((value: unknown) => void) | null } = { resolveB: null };
    const fetchMock = vi.fn((url: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const urlStr = String(url);
      if (method === 'GET' && urlStr.includes('/api/workflows/wf-a')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(backupWorkflowFixture('wf-a')),
          text: () => Promise.resolve(''),
        });
      }
      if (method === 'GET' && urlStr.includes('/api/workflows/wf-b')) {
        return new Promise((resolve) => {
          pending.resolveB = resolve;
        });
      }
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ error: `unhandled ${method} ${urlStr}` }),
        text: () => Promise.resolve('not found'),
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { navigate } = renderWithNavigator(<SimpleJobBuilderPage />, { workflowId: 'wf-a' });
    expect(await screen.findByTestId('simple-destination')).toHaveValue('D:\\Sicherungen');

    // A navigate() to a different id lands while this same instance is
    // still mounted — no unmount, no key change.
    act(() => {
      navigate('job-editor', { workflowId: 'wf-b' });
    });

    // The race, reproduced deterministically: wf-b's own fetch is still
    // pending (frozen above), yet entity A's already-confirmed form is
    // still fully rendered and Save is still reachable, now under wf-b's
    // id.
    expect(screen.getByTestId('simple-destination')).toHaveValue('D:\\Sicherungen');
    const saveButton = screen.getByTestId('simple-save');

    fireEvent.click(saveButton);

    // Layer 2: `handleSave` refuses outright, because `loadedOk` was reset
    // to `false` the instant the id changed and was never confirmed for
    // wf-b — no update, and critically no cross-kind delete, is possible
    // from a save that never even reaches `buildJobPayload`.
    expect(
      await screen.findByText('Speichern fehlgeschlagen. Bitte erneut versuchen.'),
    ).toBeInTheDocument();
    // Scoped to the entity endpoints, like the guard above: the folder-access
    // hint POSTs a read-only verdict request that is not a save.
    const mutatingCalls = fetchMock.mock.calls.filter(
      (c) =>
        (c[1]?.method ?? 'GET') !== 'GET' &&
        (String(c[0]).includes('/api/jobs') || String(c[0]).includes('/api/workflows')),
    );
    expect(mutatingCalls).toHaveLength(0);

    // Not exercised further by this test, but resolve the frozen promise
    // so no pending handle is left dangling into the next test.
    pending.resolveB?.({
      ok: false,
      status: 404,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(''),
    });
  });
});

// ---------------------------------------------------------------------------
// APP-10 — create-new-then-delete-old must not duplicate on retry
// ---------------------------------------------------------------------------

// Review 2026-11-12 #2 / #3: a save rebuilt the job from the form alone, so
// a rename turned a non-deleting one-way job into a deleting mirror, switched
// a paused job back on and dropped what the form cannot show.
describe('Editing an existing job keeps what the form does not show', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function lastBody(fetchMock: ReturnType<typeof vi.fn>, method: string, urlPart: string): unknown {
    const calls = fetchMock.mock.calls.filter(
      (c) => String(c[0]).includes(urlPart) && c[1]?.method === method,
    );
    const last = calls[calls.length - 1];
    return last ? JSON.parse(String(last[1].body)) : undefined;
  }

  it('renaming a one-way job that never deleted keeps it non-deleting, paused and described', async () => {
    const fetchMock = fetchRouter({
      'GET /api/jobs/j-1': {
        ...jobFixture('j-1'),
        type: 'sync-one',
        description: 'Nachts',
        enabled: false,
        options: { conflictStrategy: 'newer-wins', deleteOrphans: false, verifyIntegrity: true },
      },
      'PUT /api/jobs/j-1': { id: 'j-1' },
      'POST /api/settings/allowed-roots/check': { data: { status: 'allowed', access: 'ok' } },
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });

    await screen.findByTestId('simple-source-0');
    expect(screen.getByTestId('simple-mode-copy')).toBeChecked();
    await user.type(screen.getByTestId('simple-name'), ' neu');
    await user.click(screen.getByTestId('simple-save'));

    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(lastBody(fetchMock, 'PUT', '/api/jobs/j-1')).toMatchObject({
      name: 'Docs neu',
      description: 'Nachts',
      enabled: false,
      options: { deleteOrphans: false, verifyIntegrity: true },
    });
  });

  it('hands a job with a schedule AND a file watcher to the advanced editor, never saving it', async () => {
    const fetchMock = fetchRouter({
      'GET /api/jobs/j-2': {
        ...jobFixture('j-2'),
        triggers: [{ type: 'schedule', cron: '0 2 * * *' }, { type: 'file-watcher' }],
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    renderBuilderWithParams({ jobId: 'j-2' });

    expect(await screen.findByText(/erweiterte Konfiguration/)).toBeInTheDocument();
    expect(screen.queryByTestId('simple-save')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.every((c) => (c[1]?.method ?? 'GET') === 'GET')).toBe(true);
  });

  it('keeps a paused Sicherung paused when it is saved again', async () => {
    const fetchMock = fetchRouter({
      'GET /api/workflows/wf-p': { ...backupWorkflowFixture('wf-p'), enabled: false },
      'PATCH /api/workflows/wf-p': { id: 'wf-p' },
      'POST /api/settings/allowed-roots/check': { data: { status: 'allowed', access: 'ok' } },
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ workflowId: 'wf-p' });

    await screen.findByTestId('simple-source-0');
    await user.click(screen.getByTestId('simple-save'));

    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(lastBody(fetchMock, 'PATCH', '/api/workflows/wf-p')).toMatchObject({ enabled: false });
  });
});

// Review 2026-11-12 #120: the jobs page is told what was saved.
describe('After a save the jobs page learns what was saved (#120)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('a new job: its id and name', async () => {
    vi.stubGlobal(
      'fetch',
      fetchRouter({
        'POST /api/settings/allowed-roots/check': { data: { status: 'allowed', access: 'ok' } },
        'POST /api/jobs': { data: { id: 'j-new' } },
      }),
    );
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Dokumente');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\a');
    await user.type(screen.getByTestId('simple-destination'), 'D:\\b');
    await user.click(screen.getByTestId('simple-save'));

    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(JSON.parse(screen.getByTestId('current-params').textContent ?? '{}')).toEqual({
      saved: 'j-new',
      savedName: 'Dokumente',
    });
  });

  it('an edited job: the id it was opened with', async () => {
    vi.stubGlobal(
      'fetch',
      fetchRouter({
        'GET /api/jobs/j-1': jobFixture('j-1'),
        'PUT /api/jobs/j-1': { id: 'j-1' },
        'POST /api/settings/allowed-roots/check': { data: { status: 'allowed', access: 'ok' } },
      }),
    );
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    await screen.findByTestId('simple-source-0');
    await user.click(screen.getByTestId('simple-save'));

    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(JSON.parse(screen.getByTestId('current-params').textContent ?? '{}')).toEqual({
      saved: 'j-1',
      savedName: 'Docs',
    });
  });
});

// Review 2026-11-12 #32: "sichern" chosen on a new job kept "Automatisch bei
// Änderungen" — every burst of edits built a full archive and "keep 3" then
// covered only the last minutes.
describe('Switching a new job to "sichern" (#32)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['custom', 'copy-change'])(
    '%s: an untouched WANN moves to the daily Sicherung schedule',
    async (tpl) => {
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, tpl);
      expect(screen.getByTestId('simple-when-auto')).toBeChecked();

      await user.click(screen.getByTestId('simple-mode-backup'));

      expect(screen.getByTestId('simple-when-schedule')).toBeChecked();
      expect(screen.getByTestId('simple-when-auto')).not.toBeChecked();
      expect(screen.getByTestId('schedule-time')).toHaveValue('03:00');
    },
  );

  it('switching back to a sync mode gives the template its WANN again', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'copy-change');
    await user.click(screen.getByTestId('simple-mode-backup'));
    await user.click(screen.getByTestId('simple-mode-copy'));
    expect(screen.getByTestId('simple-when-auto')).toBeChecked();
  });

  it('keeps a WANN the user chose, and says what "auto" means for a Sicherung', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.click(screen.getByTestId('simple-when-manual'));
    await user.click(screen.getByTestId('simple-when-auto'));

    await user.click(screen.getByTestId('simple-mode-backup'));

    const auto = screen.getByTestId('simple-when-auto');
    expect(auto).toBeChecked();
    const hint = screen.getByTestId('simple-backup-auto-hint');
    expect(hint).toHaveTextContent(i18n.t('simpleJob.backupAutoHint'));
    expect(auto).toHaveAccessibleDescription(i18n.t('simpleJob.backupAutoHint'));
  });

  it('an edited job keeps its stored trigger and shows the hint', async () => {
    vi.stubGlobal(
      'fetch',
      fetchRouter({
        'GET /api/jobs/j-1': {
          ...jobFixture('j-1'),
          triggers: [{ type: 'file-watcher' }],
        },
        'GET /api/backup/capabilities': { data: { sevenZip: true } },
      }),
    );
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    await screen.findByTestId('simple-source-0');
    expect(screen.getByTestId('simple-when-auto')).toBeChecked();

    await user.click(screen.getByTestId('simple-mode-backup'));

    expect(screen.getByTestId('simple-when-auto')).toBeChecked();
    expect(screen.getByTestId('simple-backup-auto-hint')).toBeInTheDocument();
  });

  it('saves the daily schedule, and the workflow passes the real schema', async () => {
    const fetchMock = fetchRouter({
      'POST /api/settings/allowed-roots/check': { data: { status: 'allowed', access: 'ok' } },
      'GET /api/backup/capabilities': { data: { sevenZip: true } },
      'POST /api/workflows': { data: { id: 'wf-new' } },
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Docs');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\Daten');
    await user.type(screen.getByTestId('simple-destination'), 'E:\\Sicherung');
    await user.click(screen.getByTestId('simple-mode-backup'));
    await user.click(screen.getByTestId('simple-save'));

    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    const body = lastPostBody(fetchMock, '/api/workflows') as {
      triggers: unknown[];
      steps: unknown[];
    };
    expect(body.triggers).toEqual([{ type: 'schedule', cron: '0 3 * * *' }]);
    for (const trigger of body.triggers)
      expect(TriggerSchema.safeParse(trigger).success).toBe(true);
    for (const step of body.steps) expect(WorkflowStepSchema.safeParse(step).success).toBe(true);
  });
});

describe('Changing a job into a Sicherung (cross-kind save)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function crossKindFetch(deleteFailures: number): ReturnType<typeof vi.fn> {
    let failuresLeft = deleteFailures;
    return vi.fn((url: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const u = String(url);
      const reply = (ok: boolean, body: unknown) =>
        Promise.resolve({
          ok,
          status: ok ? 200 : 500,
          json: () => Promise.resolve(body),
          text: () => Promise.resolve(JSON.stringify(body)),
        });
      if (method === 'GET' && u.includes('/api/jobs/j-1')) return reply(true, jobFixture('j-1'));
      if (method === 'POST' && u.endsWith('/api/workflows')) return reply(true, { id: 'wf-new' });
      if (method === 'DELETE' && u.includes('/api/jobs/j-1')) {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          return reply(false, { error: 'boom' });
        }
        return reply(true, {});
      }
      if (u.includes('/allowed-roots/check')) return reply(true, { data: { status: 'allowed' } });
      return reply(false, { error: `unhandled ${method} ${u}` });
    });
  }

  async function switchToBackupAndSave(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await screen.findByTestId('simple-source-0');
    await user.click(screen.getByTestId('simple-mode-backup'));
    await user.type(screen.getByTestId('simple-name-template'), 'docs_%YYYY%MM%DD');
    await user.click(screen.getByTestId('simple-save'));
    // The conversion deletes the job (and its Undo copies): confirmed in
    // SyncVault's own dialog (#35).
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(i18n.t('jobs.convertConfirm'));
    await user.click(within(dialog).getByRole('button', { name: i18n.t('jobs.convertOk') }));
  }

  const count = (fetchMock: ReturnType<typeof vi.fn>, method: string, part: string): number =>
    fetchMock.mock.calls.filter(
      (c) => (c[1]?.method ?? 'GET') === method && String(c[0]).includes(part),
    ).length;

  it('tells the user about the partial success when deleting the old job fails', async () => {
    const fetchMock = crossKindFetch(1);
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    await switchToBackupAndSave(user);

    expect(await screen.findByTestId('simple-partial-save')).toHaveTextContent(
      /alte Job konnte nicht entfernt werden/i,
    );
    expect(screen.getByTestId('current-page')).toHaveTextContent('job-editor');
  });

  it('a retry after a failed delete repeats ONLY the delete — no second workflow', async () => {
    const fetchMock = crossKindFetch(1);
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    await switchToBackupAndSave(user);
    await screen.findByTestId('simple-partial-save');

    await user.click(screen.getByTestId('simple-save'));

    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(count(fetchMock, 'POST', '/api/workflows')).toBe(1);
    expect(count(fetchMock, 'DELETE', '/api/jobs/j-1')).toBe(2);
  });

  it('a cancelled conversion creates and deletes nothing (#35)', async () => {
    const fetchMock = crossKindFetch(0);
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    await screen.findByTestId('simple-source-0');
    await user.click(screen.getByTestId('simple-mode-backup'));
    await user.type(screen.getByTestId('simple-name-template'), 'docs_%YYYY%MM%DD');
    await user.click(screen.getByTestId('simple-save'));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: i18n.t('common.cancel') }));

    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(count(fetchMock, 'POST', '/api/workflows')).toBe(0);
    expect(count(fetchMock, 'DELETE', '/api/jobs/j-1')).toBe(0);
    expect(screen.getByTestId('current-page')).toHaveTextContent('job-editor');
  });

  // #46 follow-up: the old entity goes, its previous versions in the undo
  // trash stay restorable — the delete asks the service to keep them.
  it('deletes the old job keeping its Undo copies', async () => {
    const fetchMock = crossKindFetch(0);
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    await switchToBackupAndSave(user);

    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(count(fetchMock, 'DELETE', '/api/jobs/j-1?keepUndo=true')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// CORE-7 — several folders only for a Sicherung
// ---------------------------------------------------------------------------

describe('Several source folders', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', fetchRouter({}));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('offers "add folder" only in Sicherung mode', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user);
    expect(screen.queryByTestId('simple-add-source')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('simple-mode-backup'));
    expect(screen.getByTestId('simple-add-source')).toBeInTheDocument();
  });

  it('explains — and blocks saving — when a Sicherung with two folders is switched to a sync mode', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user);
    await user.click(screen.getByTestId('simple-mode-backup'));
    await user.click(screen.getByTestId('simple-add-source'));
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\a');
    await user.type(screen.getByTestId('simple-source-1'), 'C:\\b');
    await user.click(screen.getByTestId('simple-mode-copy'));

    expect(screen.getByTestId('simple-multi-source-hint')).toHaveTextContent(
      /nur bei einer Sicherung/i,
    );
    await user.type(screen.getByTestId('simple-name'), 'x');
    await user.type(screen.getByTestId('simple-destination'), 'D:\\out');
    await user.click(screen.getByTestId('simple-save'));
    // No POST at all: neither a job nor a broken workflow.
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const posts = fetchMock.mock.calls.filter(
      (c) =>
        c[1]?.method === 'POST' &&
        (String(c[0]).endsWith('/api/jobs') || String(c[0]).endsWith('/api/workflows')),
    );
    expect(posts).toHaveLength(0);
  });
});

// Review 2026-11-12 #99: "WENN sich Dateien in diesen Ordnern ändern" stood
// above the folders even when WANN said "nach Zeitplan" or "nur manuell".
describe('The source clause follows WANN', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['schedule', 'manual'])(
    'does not speak of changing files when started by %s',
    async (when) => {
      vi.stubGlobal('fetch', fetchRouter({}));
      const user = userEvent.setup();
      renderBuilder();
      await gotoForm(user, 'custom');
      await user.click(screen.getByTestId(`simple-when-${when}`));

      expect(screen.queryByText(/in diesen Ordnern etwas ändert/)).not.toBeInTheDocument();
      expect(screen.getByText('Diese Ordner:')).toBeInTheDocument();
      // (2) #177: the field says what it is, not the clause marker.
      expect(screen.getByTestId('simple-source-0')).toHaveAccessibleName('Quellordner 1');
    },
  );

  it('keeps the WENN clause for a job started by changes', async () => {
    vi.stubGlobal('fetch', fetchRouter({}));
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.click(screen.getByTestId('simple-when-auto'));

    expect(screen.getByText(/in diesen Ordnern etwas ändert/)).toBeInTheDocument();
    expect(screen.getByTestId('simple-source-0')).toHaveAccessibleName('Quellordner 1');
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 (2) #49 / #51 — a save that deletes asks first
// ---------------------------------------------------------------------------

describe('A save that deletes something asks first', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Every folder allowed; jobs and workflows can be created, read and deleted. */
  function saveFetch(stored: Record<string, unknown> = {}): ReturnType<typeof vi.fn> {
    return vi.fn((url: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const u = String(url);
      const reply = (ok: boolean, body: unknown) =>
        Promise.resolve({
          ok,
          status: ok ? 200 : 404,
          json: () => Promise.resolve(body),
          text: () => Promise.resolve(JSON.stringify(body)),
        });
      if (u.includes('/allowed-roots/check'))
        return reply(true, { data: { status: 'allowed', access: 'ok' } });
      if (method === 'GET') {
        const hit = Object.keys(stored).find((k) => u.endsWith(k));
        return hit ? reply(true, stored[hit]) : reply(false, { error: 'unhandled' });
      }
      if (method === 'POST' && u.endsWith('/api/jobs')) return reply(true, { id: 'j-new' });
      if (method === 'PATCH' || method === 'PUT') return reply(true, { id: 'x' });
      if (method === 'DELETE') return reply(true, {});
      return reply(false, { error: `unhandled ${method} ${u}` });
    });
  }

  const calls = (fetchMock: ReturnType<typeof vi.fn>, method: string, part: string): number =>
    fetchMock.mock.calls.filter(
      (c) => (c[1]?.method ?? 'GET') === method && String(c[0]).includes(part),
    ).length;

  async function fillNewJob(
    user: ReturnType<typeof userEvent.setup>,
    mode: 'copy' | 'mirror',
  ): Promise<void> {
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-name'), 'Docs');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\Docs');
    await user.click(screen.getByTestId(`simple-mode-${mode}`));
    await user.type(screen.getByTestId('simple-destination'), 'M:\\Daten');
    await user.click(screen.getByTestId('simple-when-manual'));
  }

  it('a new mirror names the destination and saves only after the confirm', async () => {
    const fetchMock = saveFetch();
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await fillNewJob(user, 'mirror');
    await user.click(screen.getByTestId('simple-save'));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('M:\\Daten');
    expect(dialog).toHaveTextContent(/nicht gibt/);
    expect(calls(fetchMock, 'POST', '/api/jobs')).toBe(0);

    await user.click(screen.getByRole('button', { name: i18n.t('simpleJob.mirrorConfirmOk') }));
    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(calls(fetchMock, 'POST', '/api/jobs')).toBe(1);
  });

  // Review 2026-11-12 #122: the promise to bring deleted files back holds
  // only as long as the restore copies are kept.
  it.each([
    [
      'the stored maximum age',
      { '/api/settings': { data: { undoAgeLimitDays: '14' } } },
      '14 Tage',
    ],
    ['the default when nothing is stored', {}, '30 Tage'],
  ])('the mirror question names %s', async (_label, stored, days) => {
    vi.stubGlobal('fetch', saveFetch(stored));
    const user = userEvent.setup();
    renderBuilder();
    await fillNewJob(user, 'mirror');
    await user.click(screen.getByTestId('simple-save'));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(days);
  });

  it('cancelling the mirror question saves nothing and stays in the builder', async () => {
    const fetchMock = saveFetch();
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await fillNewJob(user, 'mirror');
    await user.click(screen.getByTestId('simple-save'));
    const dialog = await screen.findByRole('alertdialog');

    await user.click(within(dialog).getByRole('button', { name: i18n.t('common.cancel') }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(calls(fetchMock, 'POST', '/api/jobs')).toBe(0);
    expect(screen.getByTestId('current-page')).toHaveTextContent('job-editor');
    expect(screen.getByTestId('simple-save')).toBeEnabled();
  });

  it('a new copy job saves without a question', async () => {
    const fetchMock = saveFetch();
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await fillNewJob(user, 'copy');
    await user.click(screen.getByTestId('simple-save'));
    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  const MIRROR_JOB = {
    ...jobFixture('j-1'),
    type: 'sync-one',
    options: { conflictStrategy: 'source-wins', deleteOrphans: true },
  };

  it('renaming an existing mirror does not ask again', async () => {
    const fetchMock = saveFetch({ '/api/jobs/j-1': MIRROR_JOB });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    await user.type(await screen.findByTestId('simple-name'), ' neu');
    await user.click(screen.getByTestId('simple-save'));
    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('a mirror moved to another destination asks', async () => {
    const fetchMock = saveFetch({ '/api/jobs/j-1': MIRROR_JOB });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    const dest = await screen.findByTestId('simple-destination');
    await user.clear(dest);
    await user.type(dest, 'M:\\Anders');
    await user.click(screen.getByTestId('simple-save'));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('M:\\Anders');
  });

  // The next run deletes from the unchanged destination everything the NEW
  // source lacks — the same mass deletion the question warns about.
  it('a mirror whose source changes asks', async () => {
    const fetchMock = saveFetch({ '/api/jobs/j-1': MIRROR_JOB });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    const source = await screen.findByTestId('simple-source-0');
    await user.clear(source);
    await user.type(source, 'C:\\Anders');
    await user.click(screen.getByTestId('simple-save'));
    await screen.findByRole('alertdialog');
    expect(calls(fetchMock, 'PATCH', '/api/jobs/j-1')).toBe(0);
  });

  // #50: a stored job keeps its value; a mode switch while editing does
  // not change what it copies.
  it('an edited job keeps leaving dot-files out across a mode switch', async () => {
    vi.stubGlobal('fetch', saveFetch({ '/api/jobs/j-1': jobFixture('j-1') }));
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    const box = await screen.findByRole('checkbox', { name: i18n.t('simpleJob.skipDotFiles') });
    expect(box).toBeChecked();
    await user.click(screen.getByTestId('simple-mode-two-way'));
    expect(screen.getByRole('checkbox', { name: i18n.t('simpleJob.skipDotFiles') })).toBeChecked();
  });

  it('a copy job switched to mirror asks', async () => {
    const fetchMock = saveFetch({ '/api/jobs/j-1': jobFixture('j-1') });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    await user.click(await screen.findByTestId('simple-mode-mirror'));
    await user.click(screen.getByTestId('simple-save'));
    await screen.findByRole('alertdialog');
    expect(calls(fetchMock, 'PATCH', '/api/jobs/j-1')).toBe(0);
  });

  it('a Sicherung switched to copy says that it and its history go, and keeps it on cancel', async () => {
    const fetchMock = saveFetch({ '/api/workflows/wf-1': backupWorkflowFixture('wf-1') });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ workflowId: 'wf-1' });
    await user.click(await screen.findByTestId('simple-mode-copy'));
    await user.click(screen.getByTestId('simple-save'));

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/Verlauf/);
    expect(dialog).toHaveTextContent('D:\\Sicherungen');
    await user.click(within(dialog).getByRole('button', { name: i18n.t('common.cancel') }));
    expect(calls(fetchMock, 'POST', '/api/jobs')).toBe(0);
    expect(calls(fetchMock, 'DELETE', '/api/workflows/wf-1')).toBe(0);
    expect(screen.getByTestId('current-page')).toHaveTextContent('job-editor');
  });

  it('a confirmed Sicherung → copy creates the job before deleting the Sicherung', async () => {
    const fetchMock = saveFetch({ '/api/workflows/wf-1': backupWorkflowFixture('wf-1') });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ workflowId: 'wf-1' });
    await user.click(await screen.findByTestId('simple-mode-copy'));
    await user.click(screen.getByTestId('simple-save'));
    await screen.findByRole('alertdialog');
    await user.click(screen.getByRole('button', { name: i18n.t('simpleJob.convertFromBackupOk') }));

    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    const order = fetchMock.mock.calls
      .map((c) => `${c[1]?.method ?? 'GET'} ${String(c[0])}`)
      .filter((s) =>
        /^(POST .*\/api\/jobs|DELETE .*\/api\/workflows\/wf-1\?keepUndo=true)$/.test(s),
      );
    expect(order).toEqual([expect.stringMatching(/^POST /), expect.stringMatching(/^DELETE /)]);
  });

  it('a Sicherung that stays a Sicherung saves without a question', async () => {
    const fetchMock = saveFetch({ '/api/workflows/wf-1': backupWorkflowFixture('wf-1') });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilderWithParams({ workflowId: 'wf-1' });
    await user.type(await screen.findByTestId('simple-name'), 'x');
    await user.click(screen.getByTestId('simple-save'));
    await waitFor(() => expect(screen.getByTestId('current-page')).toHaveTextContent('jobs'));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Review 2026-11-12 (2) #53 / #177 — errors are found, linked and cleared
// ---------------------------------------------------------------------------

describe('Form errors and field names', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', fetchRouter({}));
    // jsdom has no layout: scrolling is recorded only.
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const NAME_ERROR = 'Bitte geben Sie dem Job einen Namen.';

  async function saveWithoutName(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await gotoForm(user, 'custom');
    await user.type(screen.getByTestId('simple-source-0'), 'C:\\Docs');
    await user.type(screen.getByTestId('simple-destination'), 'E:\\Ziel');
    // The name followed the source folder (#156); this test needs it empty.
    await user.clear(screen.getByTestId('simple-name'));
    await user.click(screen.getByTestId('simple-save'));
  }

  it('moves focus to the first field with an error and scrolls it into view', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await saveWithoutName(user);
    await waitFor(() => expect(screen.getByTestId('simple-name')).toHaveFocus());
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('links the error to its field', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await saveWithoutName(user);
    expect(await screen.findByText(NAME_ERROR)).toBeInTheDocument();
    expect(screen.getByTestId('simple-name')).toHaveAccessibleDescription(NAME_ERROR);
  });

  it("clears only the fixed field's error once it is edited", async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    await user.click(screen.getByTestId('simple-save'));
    expect(await screen.findByText(NAME_ERROR)).toBeInTheDocument();
    const destError = i18n.t('simpleJob.error.destination');
    expect(screen.getByText(destError)).toBeInTheDocument();

    await user.type(screen.getByTestId('simple-name'), 'Docs');
    expect(screen.queryByText(NAME_ERROR)).not.toBeInTheDocument();
    expect(screen.getByTestId('simple-name')).toHaveAttribute('aria-invalid', 'false');
    expect(screen.getByText(destError)).toBeInTheDocument();
    expect(screen.getByTestId('simple-destination')).toHaveAccessibleDescription(destError);
  });

  it('names the destination field as the visible text says, also for a Sicherung', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'backup');
    expect(screen.getByTestId('simple-destination')).toHaveAccessibleName(
      'Die Sicherung landet in diesem Ordner:',
    );
    await user.click(screen.getByTestId('simple-mode-copy'));
    expect(screen.getByTestId('simple-destination')).toHaveAccessibleName('nach diesem Ordner:');
  });

  it('names each remove button after its folder', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'backup');
    await user.click(screen.getByTestId('simple-add-source'));
    await user.click(screen.getByTestId('simple-add-source'));
    await user.type(screen.getByTestId('simple-source-1'), 'C:\\Zwei');
    expect(screen.getByRole('button', { name: 'Quellordner 1 entfernen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Quellordner 3 entfernen' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Quellordner 2 entfernen' }));
    expect(screen.queryByDisplayValue('C:\\Zwei')).not.toBeInTheDocument();
  });

  it('a Sicherung field error is described next to its hint', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'backup');
    const template = screen.getByTestId('simple-name-template');
    await user.clear(template);
    await user.type(template, 'x/y');
    await user.click(screen.getByTestId('simple-save'));
    const error = await screen.findByTestId('simple-error-nameTemplate');
    expect(template.getAttribute('aria-describedby')?.split(' ')).toEqual(
      expect.arrayContaining(['backup-template-hint', error.id]),
    );
  });

  it('puts the focus on the title once a template is picked', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'copy-change');
    expect(screen.getByRole('heading', { level: 2 })).toHaveFocus();
  });

  it.each(['copy-change', 'copy-schedule'])(
    'has no axe violations on the %s form after a failed Save',
    async (tpl) => {
      const user = userEvent.setup();
      const { container } = renderBuilder();
      await gotoForm(user, tpl);
      await user.click(screen.getByTestId('simple-save'));
      await screen.findByText(NAME_ERROR);
      expect(await axe(container)).toHaveNoViolations();
    },
  );

  it('groups the WANN options without calling the checkboxes radios', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'copy-change');
    const radios = screen.getAllByRole('radiogroup');
    for (const group of radios) {
      expect(within(group).queryAllByRole('checkbox')).toHaveLength(0);
    }
    expect(screen.getByRole('group', { name: i18n.t('simpleJob.trigger') })).toBeInTheDocument();
  });
});

// Review 2026-11-12 (2) #159: "keep 0" silently meant "keep everything".
describe('How long the Sicherungen are kept', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', fetchRouter({}));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function backupForm(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await gotoForm(user, 'backup');
    await user.type(screen.getByTestId('simple-destination'), 'E:\\Sicherung');
  }

  it('says that everything is kept and the folder grows when 0 is set', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await backupForm(user);
    fireEvent.change(screen.getByTestId('simple-keep-count'), { target: { value: '0' } });
    expect(screen.getByTestId('backup-preview')).toHaveTextContent(
      i18n.t('simpleJob.previewKeepAll'),
    );
  });

  it('puts the kept count into days for a daily schedule', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await backupForm(user);
    fireEvent.change(screen.getByTestId('simple-keep-count'), { target: { value: '7' } });
    expect(screen.getByTestId('backup-preview')).toHaveTextContent(/7 Tage/);
  });
});

// Review 2026-11-12 (2) #156: the two scheduled templates did not say what
// differs, and a job had no name until the user typed one.
describe('Choosing between a scheduled copy and a Sicherung', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', fetchRouter({}));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('the cards say one current copy vs. a full dated archive per run', () => {
    renderBuilder();
    expect(screen.getByTestId('simple-template-copy-schedule')).toHaveTextContent(/überschrieben/);
    const backup = screen.getByTestId('simple-template-backup');
    expect(backup).toHaveTextContent(/vollständig/);
    expect(backup).toHaveTextContent(/3/);
  });

  it('names a new job after its source folder', async () => {
    vi.stubGlobal('syncvault', {
      dialog: { openDirectory: vi.fn().mockResolvedValue('/data/Dokumente') },
    });
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'copy-schedule');
    await user.click(screen.getByTestId('simple-browse-source-0'));
    await waitFor(() => expect(screen.getByTestId('simple-name')).toHaveValue('Dokumente'));
  });

  it('follows a typed source folder too', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'copy-schedule');
    await user.type(screen.getByTestId('simple-source-0'), 'D:\\Praxisdaten\\');
    expect(screen.getByTestId('simple-name')).toHaveValue('Praxisdaten');
  });

  it('never replaces a name the user typed', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'copy-schedule');
    await user.type(screen.getByTestId('simple-name'), 'Mein Job');
    await user.type(screen.getByTestId('simple-source-0'), 'D:\\Praxisdaten');
    expect(screen.getByTestId('simple-name')).toHaveValue('Mein Job');
  });

  it('never renames a job that is edited', async () => {
    vi.stubGlobal('fetch', fetchRouter({ 'GET /api/jobs/j-1': jobFixture('j-1') }));
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    const source = await screen.findByTestId('simple-source-0');
    await user.clear(source);
    await user.type(source, 'D:\\Anders');
    expect(screen.getByTestId('simple-name')).toHaveValue('Docs');
  });
});

// Review 2026-11-12 (2) #157: the event checkboxes did not say what they do.
describe('Which file changes start a job', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', fetchRouter({}));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function autoForm(
    user: ReturnType<typeof userEvent.setup>,
    mode: 'copy' | 'mirror',
  ): Promise<void> {
    await gotoForm(user, 'custom');
    await user.click(screen.getByTestId(`simple-mode-${mode}`));
    await user.click(screen.getByTestId('simple-when-auto'));
  }

  it('"any change" says that it covers new and deleted files, which then show as included', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await autoForm(user, 'mirror');
    const changed = screen.getByTestId('simple-event-changed');
    expect(changed).toBeChecked();
    expect(changed).toHaveAccessibleName(/neu.*gelöscht/);
    for (const key of ['added', 'deleted']) {
      const box = screen.getByTestId(`simple-event-${key}`);
      expect(box).toBeChecked();
      expect(box).toBeDisabled();
    }
    await user.click(changed);
    expect(screen.getByTestId('simple-event-added')).toBeEnabled();
  });

  it('a copy job cannot be started by deletions alone, and says why', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await autoForm(user, 'copy');
    await user.click(screen.getByTestId('simple-event-changed'));
    const deleted = screen.getByTestId('simple-event-deleted');
    expect(deleted).not.toBeChecked();
    expect(deleted).toBeDisabled();
    expect(deleted).toHaveAccessibleDescription(i18n.t('simpleJob.eventDeletedCopyHint'));

    await user.click(screen.getByTestId('simple-mode-mirror'));
    expect(screen.getByTestId('simple-event-deleted')).toBeEnabled();
  });

  // Review 2026-11-12 #33: "abgleichen" never passes a deletion on — the
  // file comes back from the other side. The builder says so, and a
  // deletion alone cannot start a two-way job.
  it('a two-way job says that deletions are not carried over, and is not started by them alone', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'custom');
    expect(screen.getByText(i18n.t('simpleJob.modeTwoWayHint'))).toBeInTheDocument();
    expect(i18n.t('simpleJob.modeTwoWayHint')).toMatch(/Löschungen werden nicht übertragen/);
    await user.click(screen.getByTestId('simple-mode-two-way'));
    await user.click(screen.getByTestId('simple-when-auto'));
    expect(screen.getByText(i18n.t('simpleJob.eventDeletedTwoWayHint'))).toBeInTheDocument();
    await user.click(screen.getByTestId('simple-event-changed'));
    const deleted = screen.getByTestId('simple-event-deleted');
    expect(deleted).not.toBeChecked();
    expect(deleted).toBeDisabled();
    expect(deleted).toHaveAccessibleDescription(i18n.t('simpleJob.eventDeletedTwoWayHint'));

    await user.click(screen.getByTestId('simple-mode-mirror'));
    expect(screen.getByTestId('simple-event-deleted')).toBeEnabled();
    expect(screen.queryByText(i18n.t('simpleJob.eventDeletedTwoWayHint'))).not.toBeInTheDocument();
  });

  it('the WENN sentence does not claim only changes and additions', async () => {
    const user = userEvent.setup();
    renderBuilder();
    await autoForm(user, 'mirror');
    expect(screen.queryByText(/oder neu hinzukommen/)).not.toBeInTheDocument();
  });
});

// Review 2026-11-12 (2) #164: a new Sicherung preselected 7z on a machine
// without 7-Zip, saved fine and failed on its first run.
describe('A Sicherung where 7-Zip is missing', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const caps = (sevenZip: boolean): Record<string, unknown> => ({
    'GET /api/backup/capabilities': { data: { sevenZip } },
  });

  it('a new one starts with ZIP, and 7z is offered disabled with the reason', async () => {
    vi.stubGlobal('fetch', fetchRouter(caps(false)));
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'backup');
    const select = screen.getByTestId('simple-backup-format');
    await waitFor(() => expect(select).toHaveValue('zip'));
    expect(screen.getByRole('option', { name: i18n.t('simpleJob.format7z') })).toBeDisabled();
    expect(select).toHaveAccessibleDescription(
      expect.stringContaining(i18n.t('simpleJob.format7zUnavailable')),
    );
  });

  it('keeps 7z where 7-Zip is there', async () => {
    const fetchMock = fetchRouter(caps(true));
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderBuilder();
    await gotoForm(user, 'backup');
    await waitFor(() =>
      expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/capabilities'))).toBe(true),
    );
    expect(screen.getByTestId('simple-backup-format')).toHaveValue('7z');
    expect(screen.queryByText(i18n.t('simpleJob.format7zUnavailable'))).not.toBeInTheDocument();
  });

  // Editing an existing copy job into a Sicherung: the form carries the
  // new-job default 7z, nobody chose it, and nothing protects a stored one.
  it('an edited job turned into a Sicherung starts with ZIP too', async () => {
    vi.stubGlobal('fetch', fetchRouter({ ...caps(false), 'GET /api/jobs/j-1': jobFixture('j-1') }));
    const user = userEvent.setup();
    renderBuilderWithParams({ jobId: 'j-1' });
    await user.click(await screen.findByTestId('simple-mode-backup'));
    const select = await screen.findByTestId('simple-backup-format');
    await waitFor(() => expect(select).toHaveValue('zip'));
  });

  it('never changes the format of a stored 7z Sicherung, but says why it will fail', async () => {
    const stored = backupWorkflowFixture('wf-7');
    const steps = (stored['steps'] as Array<{ type: string; config: Record<string, unknown> }>).map(
      (st) => (st.type === 'backup' ? { ...st, config: { ...st.config, format: '7z' } } : st),
    );
    vi.stubGlobal(
      'fetch',
      fetchRouter({ ...caps(false), 'GET /api/workflows/wf-7': { ...stored, steps } }),
    );
    renderBuilderWithParams({ workflowId: 'wf-7' });
    const select = await screen.findByTestId('simple-backup-format');
    expect(await screen.findByText(i18n.t('simpleJob.format7zUnavailable'))).toBeInTheDocument();
    expect(select).toHaveValue('7z');
  });
});
