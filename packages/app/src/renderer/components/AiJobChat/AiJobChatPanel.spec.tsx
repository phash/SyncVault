// ---------------------------------------------------------------------------
// SyncVault — AiJobChatPanel Tests (SDD)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../../i18n/index.js';
import { AiJobChatPanel } from './AiJobChatPanel.js';

// ---------------------------------------------------------------------------
// Mock useServiceApi — use a stable mock object so api reference doesn't
// change on every render (which would cause checkStatus to re-run).
// ---------------------------------------------------------------------------

const mockFetchAiStatus = vi.fn();
const mockActivateAiLicense = vi.fn();
const mockSetAiModel = vi.fn();
const mockAiChat = vi.fn();

// Stable reference — returned from useServiceApi on every call.
const stableMockApi = {
  fetchAiStatus: mockFetchAiStatus,
  activateAiLicense: mockActivateAiLicense,
  setAiModel: mockSetAiModel,
  aiChat: mockAiChat,
};

vi.mock('../../hooks/useServiceApi.js', () => ({
  useServiceApi: () => stableMockApi,
}));

// jsdom doesn't implement scrollIntoView — polyfill it.
window.HTMLElement.prototype.scrollIntoView = vi.fn();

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
  });

  // ── Rendering ────────────────────────────────────────────────────────

  it('renders the dialog with testid', async () => {
    mockFetchAiStatus.mockResolvedValue({ licensed: false, modelLoaded: false, modelPath: null });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    expect(screen.getByTestId('ai-chat-panel')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows close button', async () => {
    mockFetchAiStatus.mockResolvedValue({ licensed: false, modelLoaded: false, modelPath: null });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    expect(screen.getByTestId('ai-chat-close')).toBeInTheDocument();
  });

  it('calls onClose when close button clicked', async () => {
    mockFetchAiStatus.mockResolvedValue({ licensed: false, modelLoaded: false, modelPath: null });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    fireEvent.click(screen.getByTestId('ai-chat-close'));
    expect(onClose).toHaveBeenCalled();
  });

  it('calls onClose when Escape key is pressed', async () => {
    mockFetchAiStatus.mockResolvedValue({ licensed: false, modelLoaded: false, modelPath: null });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  // ── Unlicensed state ─────────────────────────────────────────────────

  it('shows license activation UI when unlicensed', async () => {
    mockFetchAiStatus.mockResolvedValue({ licensed: false, modelLoaded: false, modelPath: null });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-license-input')).toBeInTheDocument();
    });
    expect(screen.getByTestId('ai-license-activate')).toBeInTheDocument();
  });

  it('activate button is disabled when license input is empty', async () => {
    mockFetchAiStatus.mockResolvedValue({ licensed: false, modelLoaded: false, modelPath: null });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-license-activate')).toBeDisabled();
    });
  });

  it('calls activateAiLicense when activate button is clicked', async () => {
    // First status check: unlicensed; second (after activation): still unlicensed (simplest flow)
    mockFetchAiStatus.mockResolvedValue({ licensed: false, modelLoaded: false, modelPath: null });
    mockActivateAiLicense.mockResolvedValue({ activated: true });

    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-license-input')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId('ai-license-input'), {
      target: { value: 'AAAAA-BBBBB-CCCCC-DDDDD' },
    });
    fireEvent.click(screen.getByTestId('ai-license-activate'));

    await waitFor(() => {
      expect(mockActivateAiLicense).toHaveBeenCalledWith('AAAAA-BBBBB-CCCCC-DDDDD');
    });
  });

  it('shows error message when license activation fails', async () => {
    mockFetchAiStatus.mockResolvedValue({ licensed: false, modelLoaded: false, modelPath: null });
    mockActivateAiLicense.mockRejectedValue(new Error('Invalid license key'));

    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-license-input')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId('ai-license-input'), {
      target: { value: 'BAD-KEY-HERE-AAAA' },
    });
    fireEvent.click(screen.getByTestId('ai-license-activate'));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
  });

  // ── No-model state ───────────────────────────────────────────────────

  it('shows model path UI when licensed but no model', async () => {
    mockFetchAiStatus.mockResolvedValue({ licensed: true, modelLoaded: false, modelPath: null });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-model-path-input')).toBeInTheDocument();
    });
    expect(screen.getByTestId('ai-model-load')).toBeInTheDocument();
  });

  // ── Ready / chat state ───────────────────────────────────────────────

  it('shows chat interface when licensed and model ready', async () => {
    mockFetchAiStatus.mockResolvedValue({
      licensed: true,
      modelLoaded: true,
      modelPath: '/m.gguf',
    });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
    });
    expect(screen.getByTestId('ai-chat-send')).toBeInTheDocument();
  });

  it('send button disabled when input is empty', async () => {
    mockFetchAiStatus.mockResolvedValue({
      licensed: true,
      modelLoaded: true,
      modelPath: '/m.gguf',
    });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-send')).toBeDisabled();
    });
  });

  it('sends a message and shows AI reply', async () => {
    mockFetchAiStatus.mockResolvedValue({
      licensed: true,
      modelLoaded: true,
      modelPath: '/m.gguf',
    });
    mockAiChat.mockResolvedValue('Sure! Here is your job config…');

    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByTestId('ai-chat-input'), {
      target: { value: 'Back up my documents' },
    });
    fireEvent.click(screen.getByTestId('ai-chat-send'));

    await waitFor(() => {
      expect(mockAiChat).toHaveBeenCalled();
      expect(screen.getByText('Sure! Here is your job config…')).toBeInTheDocument();
    });
  });

  it('sends message on Enter key', async () => {
    mockFetchAiStatus.mockResolvedValue({
      licensed: true,
      modelLoaded: true,
      modelPath: '/m.gguf',
    });
    mockAiChat.mockResolvedValue('Got it!');

    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
    });

    const input = screen.getByTestId('ai-chat-input');
    fireEvent.change(input, { target: { value: 'Hello' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: false });

    await waitFor(() => {
      expect(mockAiChat).toHaveBeenCalled();
    });
  });

  it('does not send on Shift+Enter', async () => {
    mockFetchAiStatus.mockResolvedValue({
      licensed: true,
      modelLoaded: true,
      modelPath: '/m.gguf',
    });
    render(<AiJobChatPanel onClose={onClose} />, { wrapper: Wrapper });

    await waitFor(() => {
      expect(screen.getByTestId('ai-chat-input')).toBeInTheDocument();
    });

    const input = screen.getByTestId('ai-chat-input');
    fireEvent.change(input, { target: { value: 'Hello' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });

    expect(mockAiChat).not.toHaveBeenCalled();
  });
});
