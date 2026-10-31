// The endless indeterminate sweep must stop under reduced motion: tokens.css
// only shortens durations to 0.01ms, which makes an infinite loop strobe.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseCssRules, selectorsOf } from '../test-utils/css-rules.js';

const rules = parseCssRules(readFileSync(path.join(__dirname, 'components.css'), 'utf8'));

describe('live card indeterminate bar under reduced motion', () => {
  it('turns the animation off instead of shortening it', () => {
    const rule = rules.find(
      (r) =>
        selectorsOf(r).includes('.sv-wf-live__indeterminate') &&
        r.atRules.some((a) => a.includes('prefers-reduced-motion')),
    );
    expect(rule).toBeDefined();
    expect(rule?.declarations.get('animation')).toBe('none');
  });
});

describe('speed curve motion', () => {
  it('declares no animation or transition — the curve simply redraws', () => {
    const curveRules = rules.filter((r) =>
      selectorsOf(r).some((sel) => sel.includes('.sv-speed-curve')),
    );
    expect(curveRules.length).toBeGreaterThan(0);
    for (const rule of curveRules) {
      expect(rule.declarations.has('animation')).toBe(false);
      expect(rule.declarations.has('transition')).toBe(false);
    }
  });
});
