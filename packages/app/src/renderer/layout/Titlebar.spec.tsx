import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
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
});
