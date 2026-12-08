import type { Meta, StoryObj } from '@storybook/react';
import { Select } from './Select';

const sampleOptions = [
  { value: 'mirror', label: 'Mirror' },
  { value: 'backup', label: 'Copy' },
  { value: 'sync-two', label: 'Two-way sync' },
];

const meta: Meta<typeof Select> = {
  title: 'UI/Select',
  component: Select,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
};

export default meta;
type Story = StoryObj<typeof Select>;

export const Default: Story = {
  args: {
    label: 'Job type',
    options: sampleOptions,
  },
};

export const WithHint: Story = {
  args: {
    label: 'Job type',
    options: sampleOptions,
    hint: 'Choose the storage backend for this backup job.',
  },
};

export const WithError: Story = {
  args: {
    label: 'Job type',
    options: sampleOptions,
    error: 'Please select an adapter.',
  },
};

export const Disabled: Story = {
  args: {
    label: 'Job type',
    options: sampleOptions,
    disabled: true,
  },
};
