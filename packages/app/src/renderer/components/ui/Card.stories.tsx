import type { Meta, StoryObj } from '@storybook/react';
import { Card } from './Card';

const meta: Meta<typeof Card> = {
  title: 'UI/Card',
  component: Card,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  argTypes: {
    hoverable: { control: 'boolean' },
  },
};

export default meta;
type Story = StoryObj<typeof Card>;

export const Default: Story = {
  args: {
    children: 'This is a basic card with some content inside.',
  },
};

export const Hoverable: Story = {
  args: {
    hoverable: true,
    children: 'Hover over this card to see the shadow effect.',
  },
};

export const WithRichContent: Story = {
  args: {
    children: null,
  },
  render: (args) => (
    <Card {...args}>
      <h3 style={{ margin: '0 0 8px 0', color: 'var(--sv-text-primary)' }}>Backup Job</h3>
      <p style={{ margin: 0, color: 'var(--sv-text-secondary)', fontSize: '14px' }}>
        Last run: 2 minutes ago. 142 files synced.
      </p>
    </Card>
  ),
};
