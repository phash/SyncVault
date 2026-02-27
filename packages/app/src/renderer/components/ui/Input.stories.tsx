import type { Meta, StoryObj } from '@storybook/react';
import { Input } from './Input';

const meta: Meta<typeof Input> = {
  title: 'UI/Input',
  component: Input,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
};

export default meta;
type Story = StoryObj<typeof Input>;

export const Default: Story = {
  args: {
    label: 'Job Name',
    placeholder: 'Enter a name...',
  },
};

export const WithHint: Story = {
  args: {
    label: 'Source Path',
    hint: 'The folder to back up.',
    placeholder: 'C:\\Users\\...',
  },
};

export const WithError: Story = {
  args: {
    label: 'Destination',
    error: 'Path does not exist.',
    value: 'Z:\\invalid',
  },
};

export const Disabled: Story = {
  args: {
    label: 'Locked Field',
    disabled: true,
    value: 'Cannot edit',
  },
};

export const Password: Story = {
  args: {
    label: 'Encryption Key',
    type: 'password',
    placeholder: 'Enter passphrase...',
  },
};
