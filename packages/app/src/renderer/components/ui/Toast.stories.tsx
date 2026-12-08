import type { Meta, StoryObj } from '@storybook/react';
import { Toast } from './Toast';

const meta: Meta<typeof Toast> = {
  title: 'UI/Toast',
  component: Toast,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  argTypes: {
    type: {
      control: 'select',
      options: ['success', 'error', 'warning', 'info'],
    },
  },
};

export default meta;
type Story = StoryObj<typeof Toast>;

export const Success: Story = {
  args: {
    type: 'success',
    message: 'Backup completed successfully.',
    onClose: () => {},
  },
};

export const Error: Story = {
  args: {
    type: 'error',
    message: 'The destination drive is not reachable.',
    onClose: () => {},
  },
};

export const Warning: Story = {
  args: {
    type: 'warning',
    message: '3 files were skipped due to permission errors.',
    onClose: () => {},
  },
};

export const Info: Story = {
  args: {
    type: 'info',
    message: 'Sync job is running in the background.',
    onClose: () => {},
  },
};
