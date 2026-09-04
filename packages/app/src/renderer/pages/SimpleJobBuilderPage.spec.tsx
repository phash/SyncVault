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

describe('SimpleJobBuilderPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders the template picker first for a new job', () => {
    render(<SimpleJobBuilderPage />, { wrapper: Wrapper });
    expect(screen.getByTestId('simple-job-builder')).toBeInTheDocument();
    expect(screen.getByTestId('simple-template-picker')).toBeInTheDocument();
    expect(screen.getByTestId('simple-template-two-way')).toBeInTheDocument();
    expect(screen.getByTestId('simple-template-backup')).toBeInTheDocument();
  });

  it('selecting "Eigener Job" opens the form', async () => {
    const user = userEvent.setup();
    render(<SimpleJobBuilderPage />, { wrapper: Wrapper });
    await gotoForm(user, 'custom');
    expect(screen.getByTestId('simple-name')).toBeInTheDocument();
  });

  it('a template pre-selects the mode (two-way)', async () => {
    const user = userEvent.setup();
    render(<SimpleJobBuilderPage />, { wrapper: Wrapper });
    await gotoForm(user, 'two-way');
    expect(screen.getByTestId('simple-mode-two-way')).toBeChecked();
  });

  it('shows a validation error when saving an empty form', async () => {
    const user = userEvent.setup();
    render(<SimpleJobBuilderPage />, { wrapper: Wrapper });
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
    render(<SimpleJobBuilderPage />, { wrapper: Wrapper });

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
    render(<SimpleJobBuilderPage />, { wrapper: Wrapper });
    await gotoForm(user, 'custom');
    await user.click(screen.getByTestId('simple-cancel'));
    expect(screen.getByTestId('current-page')).toHaveTextContent('jobs');
  });
});
