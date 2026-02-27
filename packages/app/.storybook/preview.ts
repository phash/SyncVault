import type { Preview } from '@storybook/react';

// Inject CSS custom properties used by all components
// (same variables defined in the app's CSS)
const cssVars = `
  :root {
    --sv-accent: #4a9eff;
    --sv-text-on-accent: #ffffff;
    --sv-gradient-button: #1e3a5f;
    --sv-border-default: #1e4080;
    --sv-text-primary: #e8edf4;
    --sv-text-secondary: #7a9bc0;
    --sv-surface-base: #12253e;
    --sv-shadow-sm: 0 1px 3px rgba(0,0,0,0.3);
    --sv-shadow-xs: 0 1px 2px rgba(0,0,0,0.2);
    --sv-status-error: #ef4444;
    --sv-status-error-bg: rgba(239,68,68,0.1);
    --sv-status-success: #22c55e;
    --sv-status-success-bg: rgba(34,197,94,0.1);
    --sv-status-warning: #f59e0b;
    --sv-status-warning-bg: rgba(245,158,11,0.1);
    --sv-status-info: #4a9eff;
    --sv-status-info-bg: rgba(74,158,255,0.1);
    --sv-font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif;
    --sv-font-size-sm: 12px;
    --sv-font-size-md: 14px;
    --sv-font-size-lg: 16px;
    --sv-radius-sm: 6px;
    --sv-radius-pill: 999px;
    --sv-space-1: 4px;
    --sv-space-2: 8px;
    --sv-line-height-normal: 1.5;
    --sv-duration-fast: 150ms;
  }
  body { background: #0d1f35; color: #e8edf4; font-family: var(--sv-font-family); margin: 0; padding: 16px; }
`;

// Inject CSS into the document head
if (typeof document !== 'undefined') {
  const style = document.createElement('style');
  style.textContent = cssVars;
  document.head.appendChild(style);
}

const preview: Preview = {
  parameters: {
    backgrounds: {
      default: 'dark',
      values: [
        { name: 'dark', value: '#0d1f35' },
        { name: 'surface', value: '#12253e' },
      ],
    },
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/i,
      },
    },
  },
};

export default preview;
