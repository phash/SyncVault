import type { Meta, StoryObj } from '@storybook/react';
import { EmptyState } from './EmptyState';

const meta: Meta<typeof EmptyState> = {
  title: 'UI/EmptyState',
  component: EmptyState,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
};

export default meta;
type Story = StoryObj<typeof EmptyState>;

export const Default: Story = {
  args: {
    title: 'No backup jobs',
  },
};

export const WithDescription: Story = {
  args: {
    title: 'No backup jobs',
    description: 'Create your first backup job to get started with SyncVault.',
  },
};

export const WithAction: Story = {
  args: {
    title: 'No backup jobs',
    description: 'Create your first backup job to get started with SyncVault.',
    actionLabel: 'Create Job',
    onAction: () => {},
  },
};

export const CustomIcon: Story = {
  args: {
    icon: '\uD83D\uDD0D',
    title: 'No results found',
    description: 'Try adjusting your search or filter criteria.',
  },
};

export const NoLogs: Story = {
  args: {
    icon: '\uD83D\uDCDC',
    title: 'No logs yet',
    description: 'Run a backup job to see logs here.',
  },
};
