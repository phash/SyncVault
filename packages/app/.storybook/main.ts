import type { StorybookConfig } from '@storybook/react-vite';

const config: StorybookConfig = {
  stories: ['../src/**/*.stories.@(ts|tsx)'],
  // DEP-05 (v0.5.x): @storybook/addon-essentials was folded into Storybook 10
  // core. Keeping the standalone SB8 addon caused the 8.x↔10.x version
  // mismatch (and its vulnerable transitive uuid/esbuild). Removed — the
  // essentials (controls, actions, docs, viewport, …) ship with SB10 core.
  addons: [],
  framework: {
    name: '@storybook/react-vite',
    options: {},
  },
  docs: {
    autodocs: 'tag',
  },
};

export default config;
