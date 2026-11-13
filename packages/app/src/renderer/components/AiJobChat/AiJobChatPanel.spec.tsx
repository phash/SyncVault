// ---------------------------------------------------------------------------
// SyncVault — AiJobChatPanel Tests (SDD)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { ServiceApiError } from '../../hooks/useServiceApi.js';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { AiJobChatPanel } from './AiJobChatPanel.js';

// ---------------------------------------------------------------------------
// Mock useServiceApi — use a stable mock object so api reference doesn't
// change on every render (which would cause checkStatus to re-run).
// ---------------------------------------------------------------------------

const mockFetchOllamaStatus = vi.fn();
const mockProviderChat = vi.fn();
const mockStartOllamaPull = vi.fn();
const mockGetPullStatus = vi.fn();
const mockCancelOllamaPull = vi.fn();
const mockTestProvider = vi.fn();

// Stable reference — returned from useServiceApi on every call.
const stableMockApi = {
  fetchOllamaStatus: mockFetchOllamaStatus,
  providerChat: mockProviderChat,
  startOllamaPull: mockStartOllamaPull,
  getPullStatus: mockGetPullStatus,
  cancelOllamaPull: mockCancelOllamaPull,
  testProvider: mockTestProvider,
};

vi.mock('../../hooks/useServiceApi.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useServiceApi.js')>()),
  useServiceApi: () => stableMockApi,
}));

// jsdom doesn't implement scrollIntoView — polyfill it.
window.HTMLElement.prototype.scrollIntoView = vi.fn();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ollamaStatus(overrides?: Record<string, unknown>) {
  return {
    running: false,
    models: [],
    backend: 'ollama' as const,
    ollamaModel: 'phi3:mini',
    configured: true,
    anthropicKeySet: false,
    anthropicModel: 'claude-haiku-4-5-20251001',
    availableAnthropicModels: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AiJobChatPanel', () => {
  const onClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    // Default: ollama backend, configured, not running → 'error' state.
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus());
  });

  // ── Rendering ────────────────────────────────────────────────────────

  it('renders the dialog with testid', async () => {
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    expect(screen.getByTestId('ai-chat-panel')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows close button', async () => {
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    expect(screen.getByTestId('ai-chat-close')).toBeInTheDocument();
  });

  it('calls onClose when close button clicked', async () => {
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByTestId('ai-chat-close'));
    expect(onClose).toHaveBeenCalled();
  });

  it('calls onClose when Escape key is pressed', async () => {
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  // ── Not-configured state ─────────────────────────────────────────────

  it('shows setup UI when not configured', async () => {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ configured: false }));
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      // Chat interface should NOT be visible — we're in setup mode
      expect(screen.queryByTestId('ai-chat-input')).not.toBeInTheDocument();
    });
  });

  it('shows download button when not configured', async () => {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ configured: false }));
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      // Download button should be visible
      const btns = screen.getAllByRole('button');
      expect(btns.length).toBeGreaterThan(1); // close + download
    });
  });

  it('calls startOllamaPull when download button is clicked', async () => {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ configured: false, running: true }));
    mockStartOllamaPull.mockResolvedValue({ pullId: 'pull-123' });
    mockGetPullStatus.mockResolvedValue({
      model: 'phi3:mini',
      status: 'success',
      percent: 100,
      done: true,
    });
    // After pull, re-check shows configured + running
    mockFetchOllamaStatus
      .mockResolvedValueOnce(ollamaStatus({ configured: false, running: true }))
      .mockResolvedValue(ollamaStatus({ running: true }));

    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      const btns = screen.getAllByRole('button');
      expect(btns.length).toBeGreaterThan(1);
    });

    // Find the download/setup button (not the close button)
    const downloadBtn = screen
      .getAllByRole('button')
      .find((b) => b !== screen.getByTestId('ai-chat-close'))!;
    fireEvent.click(downloadBtn);

    await waitFor(() => {
      expect(mockStartOllamaPull).toHaveBeenCalled();
    });
  });

  // ── Ollama ready state ───────────────────────────────────────────────

  it('shows chat interface when ollama is running', async () => {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ running: true }));
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
    });
    expect(screen.getByTestId('ai-chat-send')).toBeInTheDocument();
  });

  it('send button disabled when input is empty', async () => {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ running: true }));
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-send')).toBeDisabled();
    });
  });

  it('sends a message via ollama and shows AI reply', async () => {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ running: true }));
    mockProviderChat.mockResolvedValue('Sure! Here is your job config…');

    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId('ai-chat-input'), {
      target: { value: 'Back up my documents' },
    });
    fireEvent.click(screen.getByTestId('ai-chat-send'));

    await waitFor(() => {
      expect(mockProviderChat).toHaveBeenCalled();
      expect(screen.getByText('Sure! Here is your job config…')).toBeInTheDocument();
    });
  });

  it('sends message on Enter key', async () => {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ running: true }));
    mockProviderChat.mockResolvedValue('Got it!');

    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
    });

    const input = screen.getByTestId('ai-chat-input');
    fireEvent.change(input, { target: { value: 'Hello' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    await waitFor(() => {
      expect(mockProviderChat).toHaveBeenCalled();
    });
  });

  it('does not send on Shift+Enter', async () => {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ running: true }));
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
    });

    const input = screen.getByTestId('ai-chat-input');
    fireEvent.change(input, { target: { value: 'Hello' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });

    expect(mockProviderChat).not.toHaveBeenCalled();
  });

  // ── Anthropic backend ────────────────────────────────────────────────

  it('shows chat interface when anthropic key is set', async () => {
    mockFetchOllamaStatus.mockResolvedValue(
      ollamaStatus({ backend: 'anthropic', anthropicKeySet: true }),
    );
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
    });
    expect(screen.getByTestId('ai-chat-send')).toBeInTheDocument();
  });

  it('sends a message via anthropic and shows AI reply', async () => {
    mockFetchOllamaStatus.mockResolvedValue(
      ollamaStatus({ backend: 'anthropic', anthropicKeySet: true }),
    );
    mockProviderChat.mockResolvedValue('Here is a backup plan…');

    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId('ai-chat-input'), {
      target: { value: 'Help me back up my photos' },
    });
    fireEvent.click(screen.getByTestId('ai-chat-send'));

    await waitFor(() => {
      expect(mockProviderChat).toHaveBeenCalled();
      expect(screen.getByText('Here is a backup plan…')).toBeInTheDocument();
    });
  });

  it('shows not-configured when anthropic key is missing', async () => {
    mockFetchOllamaStatus.mockResolvedValue(
      ollamaStatus({ backend: 'anthropic', anthropicKeySet: false }),
    );
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      // Setup UI should appear — no chat input
      expect(screen.queryByTestId('ai-chat-input')).not.toBeInTheDocument();
    });
  });

  // ── APP-13: pull polling ─────────────────────────────────────────────

  it('polls the pull status no faster than every 2 s and reports a failed poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ configured: false, running: true }));
      mockStartOllamaPull.mockResolvedValue({ pullId: 'p1' });
      mockGetPullStatus
        .mockResolvedValueOnce({ model: 'm', status: 'dl', percent: 1, done: false })
        .mockRejectedValueOnce(new Error('429'));
      render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
      fireEvent.click(await screen.findByTestId('ai-setup-pull-btn'));
      await waitFor(() => expect(mockGetPullStatus).toHaveBeenCalledTimes(1));

      await vi.advanceTimersByTimeAsync(1_500);
      expect(mockGetPullStatus).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(600);
      expect(mockGetPullStatus).toHaveBeenCalledTimes(2);
      expect(await screen.findByTestId('ai-setup-pull-error')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling when the panel unmounts', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ configured: false, running: true }));
      mockStartOllamaPull.mockResolvedValue({ pullId: 'p1' });
      mockGetPullStatus.mockResolvedValue({ model: 'm', status: 'dl', percent: 1, done: false });
      const { unmount } = render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
      fireEvent.click(await screen.findByTestId('ai-setup-pull-btn'));
      await waitFor(() => expect(mockGetPullStatus).toHaveBeenCalledTimes(1));
      unmount();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockGetPullStatus).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Review 2026-11-12 #179: under reduced motion the chat jumps to the newest
// message instead of gliding there.
describe('AiJobChatPanel — reduced motion (#179)', () => {
  const original = window.matchMedia;
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus());
  });
  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: original,
    });
  });

  it.each([
    [true, 'auto'],
    [false, 'smooth'],
  ])('reduce=%s scrolls to a new message with behavior %s', async (reduce, behavior) => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({ matches: reduce, media: query }),
    });
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ running: true }));
    mockProviderChat.mockResolvedValue('Got it!');
    render(<AiJobChatPanel onClose={vi.fn()} />, { wrapper: Wrapper });
    const input = await screen.findByTestId('ai-chat-input');
    fireEvent.change(input, { target: { value: 'Hello' } });
    fireEvent.click(screen.getByTestId('ai-chat-send'));
    await screen.findByText('Got it!');
    expect(window.HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior });
  });
});

// Review 2026-11-12 #54: raw JSON / English server text and no next step.
describe('AiJobChatPanel — plain messages (#54)', () => {
  const onClose = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function sendOne(error: unknown): Promise<HTMLElement> {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ running: true }));
    mockProviderChat.mockRejectedValue(error);
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    fireEvent.change(await screen.findByTestId('ai-chat-input'), { target: { value: 'Hallo' } });
    fireEvent.click(screen.getByTestId('ai-chat-send'));
    return screen.findByTestId('ai-message-assistant');
  }

  it('says "too many requests" instead of the 429 body', async () => {
    const bubble = await sendOne(
      new ServiceApiError(
        '{"statusCode":429,"error":"Too Many Requests","message":"Rate limit exceeded. Retry after 5s."}',
        429,
      ),
    );
    expect(bubble).toHaveTextContent(/Zu viele Anfragen/);
    expect(bubble.textContent).not.toContain('{');
    expect(bubble).not.toHaveTextContent('Too Many Requests');
  });

  it('says the AI answer failed instead of {"error":"Chat failed"}', async () => {
    const bubble = await sendOne(new ServiceApiError('{"error":"Chat failed"}', 500));
    expect(bubble).toHaveTextContent(/Fehler bei der KI-Antwort/);
    expect(bubble.textContent).not.toContain('{');
  });

  it('says the AI took too long when the service answers 504 ai-timeout (#110)', async () => {
    const bubble = await sendOne(
      new ServiceApiError('{"error":"AI request timed out","code":"ai-timeout"}', 504),
    );
    expect(bubble).toHaveTextContent(/hat zu lange/);
    expect(bubble).not.toHaveTextContent(/Fehler bei der KI-Antwort/);
  });

  it('says the service is unreachable when the request never arrived', async () => {
    const bubble = await sendOne(new TypeError('Failed to fetch'));
    expect(bubble).toHaveTextContent(/nicht erreichbar/);
  });

  it('when Ollama does not run, says so, links the install and offers a re-check, not a download', async () => {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ configured: false, running: false }));
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    expect(await screen.findByText(/Ollama läuft nicht/)).toBeInTheDocument();
    expect(screen.getByText(/ollama\.com/)).toBeInTheDocument();
    expect(screen.queryByTestId('ai-setup-pull-btn')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Erneut prüfen/ }));
    await waitFor(() => expect(mockFetchOllamaStatus).toHaveBeenCalledTimes(2));
  });

  it('names a failed download plainly, never the raw "Pull failed"', async () => {
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ configured: false, running: true }));
    mockStartOllamaPull.mockResolvedValue({ pullId: 'p1' });
    mockGetPullStatus.mockResolvedValue({
      model: 'm',
      status: '',
      percent: 0,
      done: true,
      error: 'Pull failed',
    });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    fireEvent.click(await screen.findByTestId('ai-setup-pull-btn'));
    const error = await screen.findByTestId('ai-setup-pull-error');
    expect(error).toHaveTextContent(/Download fehlgeschlagen/);
    expect(error).not.toHaveTextContent('Pull failed');
  });

  // Review 2026-11-12 #177: Ollama ran without the chosen model, the panel
  // opened into the chat and every message failed with a generic error.
  it('offers the download when Ollama runs without the chosen model', async () => {
    mockFetchOllamaStatus.mockResolvedValue(
      ollamaStatus({
        configured: false,
        running: true,
        modelInstalled: false,
        ollamaModel: 'llama3',
        models: ['phi3:mini'],
      }),
    );
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    const hint = await screen.findByTestId('ai-setup-model-missing');
    expect(hint).toHaveTextContent(/llama3/);
    expect(hint).toHaveTextContent(/nicht installiert/);
    expect(screen.getByTestId('ai-setup-pull-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-chat-input')).toBeNull();
  });

  it('says the model is missing when a chat answers 409 ai-model-missing (#177)', async () => {
    const bubble = await sendOne(
      new ServiceApiError('{"error":"AI model not installed","code":"ai-model-missing"}', 409),
    );
    expect(bubble).toHaveTextContent(/nicht installiert/);
    expect(bubble).not.toHaveTextContent(/Fehler bei der KI-Antwort/);
  });

  // Review 2026-11-12 #108: the legacy GGUF licence and model-path screens
  // were reachable only through a backend the service no longer has.
  it('an unknown backend leads to the setup screen, never to a licence or model-path form', async () => {
    mockFetchOllamaStatus.mockResolvedValue(
      ollamaStatus({ backend: 'llama-cpp', configured: true, running: false }),
    );
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    expect(await screen.findByText(/Ollama läuft nicht/)).toBeInTheDocument();
    expect(screen.queryByTestId('ai-license-input')).toBeNull();
    expect(screen.queryByTestId('ai-model-path-input')).toBeNull();
  });

  it('speaks "Sie" in the setup hint', () => {
    expect(i18n.t('ai.notConfiguredHint', { lng: 'de' })).not.toMatch(/\b(Konfiguriere|lade)\b/);
  });
});

// Review 2026-11-12 #172: aria-modal without a focus trap or focus return.
describe('AiJobChatPanel — dialog focus (#172)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchOllamaStatus.mockResolvedValue(ollamaStatus({ running: true }));
  });

  function Host(): React.JSX.Element {
    const [open, setOpen] = useState(false);
    return (
      <I18nextProvider i18n={i18n}>
        <button type="button" onClick={() => setOpen(true)}>
          opener
        </button>
        {open && <AiJobChatPanel onClose={() => setOpen(false)} />}
      </I18nextProvider>
    );
  }

  it('moves focus into the panel, keeps Tab inside, and returns it to the opener', async () => {
    render(<Host />);
    const opener = screen.getByRole('button', { name: 'opener' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    const input = await screen.findByTestId('ai-chat-input');
    fireEvent.change(input, { target: { value: 'x' } });
    const send = screen.getByTestId('ai-chat-send');
    const close = screen.getByTestId('ai-chat-close');
    send.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(send);

    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(opener);
  });
});
