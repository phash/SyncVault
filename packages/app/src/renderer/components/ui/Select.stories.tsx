import type { Meta, StoryObj } from '@storybook/react';
import { Select } from './Select';

const sampleOptions = [
  { value: 'local', label: 'Local Folder' },
  { value: 'ftp', label: 'FTP Server' },
  { value: 'sftp', label: 'SFTP Server' },
  { value: 's3', label: 'Amazon S3' },
  { value: 'onedrive', label: 'OneDrive' },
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
    label: 'Adapter',
    options: sampleOptions,
  },
};

export const WithHint: Story = {
  args: {
    label: 'Adapter',
    options: sampleOptions,
    hint: 'Choose the storage backend for this backup job.',
  },
};

export const WithError: Story = {
  args: {
    label: 'Adapter',
    options: sampleOptions,
    error: 'Please select an adapter.',
  },
};

export const Disabled: Story = {
  args: {
    label: 'Adapter',
    options: sampleOptions,
    disabled: true,
  },
};
