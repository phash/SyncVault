import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach, expect } from 'vitest';
import { toHaveNoViolations } from 'jest-axe';

// Initialize i18n so all components get translated strings in tests
import './i18n/index.js';

expect.extend(toHaveNoViolations);

afterEach(() => {
  cleanup();
});
