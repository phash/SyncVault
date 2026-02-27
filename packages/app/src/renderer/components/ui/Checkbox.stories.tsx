import type { Meta, StoryObj } from '@storybook/react';
import { Checkbox } from './Checkbox';

const meta: Meta<typeof Checkbox> = {
  title: 'UI/Checkbox',
  component: Checkbox,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
};

export default meta;
type Story = StoryObj<typeof Checkbox>;

export const Unchecked: Story = {
  args: {
    label: 'Enable encryption',
  },
};

export const Checked: Story = {
  args: {
    label: 'Enable encryption',
    checked: true,
  },
};

export const WithError: Story = {
  args: {
    label: 'Accept terms',
    error: 'You must accept the terms.',
  },
};

export const Disabled: Story = {
  args: {
    label: 'Locked option',
    disabled: true,
    checked: true,
  },
};
