import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// Review 2026-11-12 #98: jsdom does not evaluate media queries, so the CSS
// lock that kept the sidebar 60 px wide below 1100 px is guarded as text.
const css = readFileSync(path.join(__dirname, 'global.css'), 'utf8');

describe('sidebar width in global.css', () => {
  it('never forces the sidebar width with !important', () => {
    const rules = css.match(/\[data-testid='sidebar'\][^{]*\{[^}]*\}/g) ?? [];
    for (const rule of rules) {
      expect(rule).not.toMatch(/width\s*:[^;]*!important/);
    }
  });
});
