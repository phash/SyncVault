import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { useServiceUnavailableMessage } from './useServiceUnavailableMessage.js';

function Wrapper({ children }: { children: ReactNode }) {
  return <I18nextProvider i18n={i18n}>{children}</I18nextProvider>;
}

const STORED = (): string => i18n.t('common.serviceUnavailable');

describe('useServiceUnavailableMessage (review 2026-11-12 #99)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('in embedded mode does not ask to start a Windows service', async () => {
    vi.stubGlobal('syncvault', { service: { getLink: vi.fn().mockResolvedValue('embedded') } });
    const { result } = renderHook(() => useServiceUnavailableMessage(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current(STORED())).toMatch(/SyncVault startet noch/));
    expect(result.current(STORED())).not.toMatch(/Dienst/);
  });

  it('linked to the Windows Service names the service', async () => {
    vi.stubGlobal('syncvault', { service: { getLink: vi.fn().mockResolvedValue('paired') } });
    const { result } = renderHook(() => useServiceUnavailableMessage(), { wrapper: Wrapper });
    await waitFor(() => expect(result.current(STORED())).toMatch(/SyncVault-Dienst/));
    expect(result.current(STORED())).not.toMatch(/Service nicht/);
  });

  it('leaves any other message alone', () => {
    const { result } = renderHook(() => useServiceUnavailableMessage(), { wrapper: Wrapper });
    expect(result.current('Something else')).toBe('Something else');
  });
});
