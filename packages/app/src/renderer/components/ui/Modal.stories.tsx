import type { Meta, StoryObj } from '@storybook/react';
import { Modal } from './Modal';
import { Button } from './Button';

const meta: Meta<typeof Modal> = {
  title: 'UI/Modal',
  component: Modal,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  argTypes: {
    open: { control: 'boolean' },
  },
};

export default meta;
type Story = StoryObj<typeof Modal>;

export const Default: Story = {
  args: {
    open: true,
    title: 'Confirm Delete',
    onClose: () => {},
    children: 'Are you sure you want to delete this backup job? This action cannot be undone.',
  },
};

export const WithActions: Story = {
  args: {
    open: true,
    title: 'Create New Job',
    onClose: () => {},
  },
  render: (args) => (
    <Modal {...args}>
      <p style={{ margin: '0 0 16px 0', color: 'var(--sv-text-secondary)' }}>
        Enter details for the new backup job.
      </p>
      <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
        <Button variant="ghost" onClick={args.onClose}>
          Cancel
        </Button>
        <Button variant="primary">Create</Button>
      </div>
    </Modal>
  ),
};

export const Closed: Story = {
  args: {
    open: false,
    title: 'Hidden Modal',
    onClose: () => {},
    children: 'You should not see this.',
  },
};
