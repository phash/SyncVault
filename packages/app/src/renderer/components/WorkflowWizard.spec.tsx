import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WorkflowWizard } from './WorkflowWizard.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

// Mock syncvault dialog API for folder picker
Object.defineProperty(window, 'syncvault', {
  value: {
    dialog: {
      openDirectory: vi.fn().mockResolvedValue(null),
    },
  },
  writable: true,
});

const noop = () => {};

describe('WorkflowWizard', () => {
  it('does not render when closed', () => {
    const { container } = render(
      <WorkflowWizard open={false} onClose={noop} onSave={noop} onOpenEditor={noop} />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('renders template cards when open', () => {
    render(<WorkflowWizard open={true} onClose={noop} onSave={noop} onOpenEditor={noop} />);
    expect(screen.getByText('wizard.templateBackup')).toBeInTheDocument();
    expect(screen.getByText('wizard.templateSync')).toBeInTheDocument();
    expect(screen.getByText('wizard.templatePhoto')).toBeInTheDocument();
    expect(screen.getByText('wizard.templateEncrypted')).toBeInTheDocument();
    expect(screen.getByText('wizard.templateBlank')).toBeInTheDocument();
  });

  it('shows config form when template selected', async () => {
    render(<WorkflowWizard open={true} onClose={noop} onSave={noop} onOpenEditor={noop} />);
    await userEvent.click(screen.getByText('wizard.templateBackup'));
    expect(screen.getByText('wizard.stepConfigure')).toBeInTheDocument();
    expect(screen.getByLabelText('wizard.name')).toBeInTheDocument();
    expect(screen.getByLabelText('wizard.source')).toBeInTheDocument();
    expect(screen.getByLabelText('wizard.destination')).toBeInTheDocument();
  });

  it('calls onOpenEditor for blank template immediately', async () => {
    const onOpenEditor = vi.fn();
    render(<WorkflowWizard open={true} onClose={noop} onSave={noop} onOpenEditor={onOpenEditor} />);
    await userEvent.click(screen.getByText('wizard.templateBlank'));
    expect(onOpenEditor).toHaveBeenCalledTimes(1);
    expect((onOpenEditor.mock.calls[0] as unknown[])[0]).toHaveProperty('id', 'blank');
  });

  it('calls onClose when close button clicked', async () => {
    const onClose = vi.fn();
    render(<WorkflowWizard open={true} onClose={onClose} onSave={noop} onOpenEditor={noop} />);
    const closeBtn = screen.getByLabelText('common.close');
    await userEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('navigates back from config to template selection', async () => {
    render(<WorkflowWizard open={true} onClose={noop} onSave={noop} onOpenEditor={noop} />);
    await userEvent.click(screen.getByText('wizard.templateBackup'));
    expect(screen.getByText('wizard.stepConfigure')).toBeInTheDocument();
    await userEvent.click(screen.getByText('wizard.back'));
    expect(screen.getByText('wizard.chooseTemplate')).toBeInTheDocument();
  });
});
