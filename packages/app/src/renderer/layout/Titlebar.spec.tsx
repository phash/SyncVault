import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { Titlebar } from './Titlebar.js';

describe('Titlebar', () => {
  describe('rendering', () => {
    it('should render the banner landmark', () => {
      render(<Titlebar />);
      expect(screen.getByRole('banner')).toBeInTheDocument();
    });

    it('should display the SyncVault brand name', () => {
      render(<Titlebar />);
      expect(screen.getByText('SyncVault')).toBeInTheDocument();
    });

    it('should render the minimize button', () => {
      render(<Titlebar />);
      expect(screen.getByRole('button', { name: 'Minimieren' })).toBeInTheDocument();
    });

    it('should render the maximize button', () => {
      render(<Titlebar />);
      expect(screen.getByRole('button', { name: 'Maximieren' })).toBeInTheDocument();
    });

    it('should render the close button', () => {
      render(<Titlebar />);
      expect(screen.getByRole('button', { name: 'Schließen' })).toBeInTheDocument();
    });
  });

  describe('testids', () => {
    it('should have data-testid on the titlebar', () => {
      render(<Titlebar />);
      expect(screen.getByTestId('titlebar')).toBeInTheDocument();
    });

    it('should have data-testid on the minimize button', () => {
      render(<Titlebar />);
      expect(screen.getByTestId('window-minimize')).toBeInTheDocument();
    });

    it('should have data-testid on the maximize button', () => {
      render(<Titlebar />);
      expect(screen.getByTestId('window-maximize')).toBeInTheDocument();
    });

    it('should have data-testid on the close button', () => {
      render(<Titlebar />);
      expect(screen.getByTestId('window-close')).toBeInTheDocument();
    });
  });

  describe('accessibility', () => {
    it('should have type="button" on all window control buttons', () => {
      render(<Titlebar />);
      const buttons = screen.getAllByRole('button');
      for (const btn of buttons) {
        expect(btn).toHaveAttribute('type', 'button');
      }
    });

    it('should render the logo icon with aria-hidden', () => {
      render(<Titlebar />);
      const logo = document.querySelector('.sv-titlebar__logo');
      expect(logo).toBeInTheDocument();
      expect(logo).toHaveAttribute('aria-hidden', 'true');
    });

    it('should render the brand container', () => {
      render(<Titlebar />);
      expect(document.querySelector('.sv-titlebar__brand')).toBeInTheDocument();
    });
  });

  // Review 2026-11-12 #180: the controls are a named group, and the middle
  // button says what it does — on a maximized window it restores.
  describe('window state (review 2026-11-12 #180)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function stubBridge(initial: boolean): {
      push: (maximized: boolean) => void;
      off: ReturnType<typeof vi.fn>;
    } {
      let listener: ((maximized: boolean) => void) | null = null;
      const off = vi.fn();
      vi.stubGlobal('syncvault', {
        window: {
          minimize: vi.fn(),
          maximize: vi.fn(),
          close: vi.fn(),
          isMaximized: vi.fn().mockResolvedValue(initial),
          onMaximizedChange: (cb: (maximized: boolean) => void) => {
            listener = cb;
            return off;
          },
        },
      });
      return {
        push: (maximized) => {
          act(() => listener?.(maximized));
        },
        off,
      };
    }

    it('names the window controls as a group', () => {
      render(<Titlebar />);
      expect(screen.getByRole('group', { name: 'Fenstersteuerung' })).toBeInTheDocument();
    });

    it('says "Wiederherstellen" while the window is maximized', async () => {
      const bridge = stubBridge(true);
      render(<Titlebar />);
      expect(
        await screen.findByRole('button', { name: 'Fenster wiederherstellen' }),
      ).toHaveAttribute('data-testid', 'window-maximize');
      bridge.push(false);
      expect(screen.getByTestId('window-maximize')).toHaveAccessibleName('Maximieren');
      bridge.push(true);
      expect(screen.getByTestId('window-maximize')).toHaveAccessibleName(
        'Fenster wiederherstellen',
      );
    });

    it('stops listening when it unmounts', () => {
      const bridge = stubBridge(false);
      const { unmount } = render(<Titlebar />);
      unmount();
      expect(bridge.off).toHaveBeenCalledTimes(1);
    });
  });
});
