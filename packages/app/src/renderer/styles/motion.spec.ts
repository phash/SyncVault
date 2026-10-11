// ---------------------------------------------------------------------------
// SyncVault — motion rules (0.10.4 §B.4)
// ---------------------------------------------------------------------------
// The purple dot "flickered very nervously". Cause in code: under reduced
// motion tokens.css set `animation-duration: 0.01ms !important` and left
// `animation-iteration-count: infinite` in place — an endless animation then
// restarts every frame and each frame shows a random phase: a strobe. RDP
// sessions often report reduced motion. On top of that the dot's keyframes
// animated a box-shadow ring around its square 1em box, and a live job card
// stacked a second animation on it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseCssRules, selectorsOf } from '../test-utils/css-rules.js';

const tokens = parseCssRules(readFileSync(path.join(__dirname, 'tokens.css'), 'utf8'));
const components = parseCssRules(readFileSync(path.join(__dirname, 'components.css'), 'utf8'));
const REDUCE = '@media (prefers-reduced-motion: reduce)';
const RUNNING_DOT = '.sv-job-card__status--running';

describe('reduced motion (B.4)', () => {
  it('stops every animation instead of shortening endless loops into a strobe', () => {
    const universal = tokens.filter(
      (r) => r.atRules.includes(REDUCE) && selectorsOf(r).includes('*'),
    );
    expect(universal).toHaveLength(1);
    const declarations = universal[0]?.declarations;
    expect(declarations?.get('animation')).toBe('none !important');
    expect(declarations?.has('animation-duration')).toBe(false);
    expect(declarations?.has('animation-iteration-count')).toBe(false);
  });
});

describe('running status dot (B.4)', () => {
  it('has exactly one animation, a calm 2 s breathe', () => {
    const animated = components.filter(
      (r) =>
        r.atRules.length === 0 &&
        selectorsOf(r).some((s) => s.endsWith(RUNNING_DOT)) &&
        (r.declarations.has('animation') || r.declarations.has('animation-name')),
    );
    expect(animated.map((r) => r.selector)).toEqual([RUNNING_DOT]);
    expect(animated[0]?.declarations.get('animation')).toBe(
      'sv-status-breathe 2s ease-in-out infinite',
    );
  });

  it('breathes with opacity only — no box-shadow ring around the glyph box', () => {
    const frames = components.filter((r) => r.atRules.includes('@keyframes sv-status-breathe'));
    expect(frames.length).toBeGreaterThan(0);
    const properties = new Set(frames.flatMap((r) => [...r.declarations.keys()]));
    expect([...properties]).toEqual(['opacity']);
  });
});
