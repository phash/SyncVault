import type { Meta, StoryObj } from '@storybook/react';
import { ErrorState } from './ErrorState';

const meta: Meta<typeof ErrorState> = {
  title: 'UI/ErrorState',
  component: ErrorState,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
};

export default meta;
type Story = StoryObj<typeof ErrorState>;

export const Default: Story = {
  args: {
    message: 'Failed to load backup jobs. The service may be unavailable.',
  },
};

export const WithRetry: Story = {
  args: {
    message: 'Could not connect to the SyncVault service.',
    onRetry: () => {},
  },
};

export const CustomRetryLabel: Story = {
  args: {
    message: 'Network error occurred.',
    onRetry: () => {},
    retryLabel: 'Try Again',
  },
};
