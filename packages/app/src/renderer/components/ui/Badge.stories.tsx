import type { Meta, StoryObj } from '@storybook/react';
import { Badge } from './Badge';

const meta: Meta<typeof Badge> = {
  title: 'UI/Badge',
  component: Badge,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  argTypes: {
    variant: {
      control: 'select',
      options: ['success', 'error', 'warning', 'info', 'neutral'],
    },
  },
};

export default meta;
type Story = StoryObj<typeof Badge>;

export const Success: Story = {
  args: { variant: 'success', children: 'Completed' },
};

export const Error: Story = {
  args: { variant: 'error', children: 'Failed' },
};

export const Warning: Story = {
  args: { variant: 'warning', children: 'Pending' },
};

export const Info: Story = {
  args: { variant: 'info', children: 'Running' },
};

export const Neutral: Story = {
  args: { variant: 'neutral', children: 'Idle' },
};
