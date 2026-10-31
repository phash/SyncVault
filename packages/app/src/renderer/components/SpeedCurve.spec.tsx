import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { SpeedCurve } from './SpeedCurve.js';

describe('SpeedCurve', () => {
  it('is a hidden SVG with one polyline and a dashed average line', () => {
    const { container } = render(
      <SpeedCurve samples={[10, 20, 40, 30]} averageBytesPerSecond={20} />,
    );
    const svg = container.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    expect(svg?.getAttribute('viewBox')).toBe('0 0 200 44');
    expect(container.querySelectorAll('polyline')).toHaveLength(1);
    const line = container.querySelector('line');
    expect(line?.getAttribute('stroke-dasharray')).toBe('3 3');
    // Scale max = 40 → the average 20 sits half way up the 44 px box.
    expect(Number(line?.getAttribute('y1'))).toBeCloseTo(22, 5);
    expect(Number(line?.getAttribute('y2'))).toBeCloseTo(22, 5);
  });

  it('scales to the average when it is higher than every sample', () => {
    const { container } = render(<SpeedCurve samples={[5, 5]} averageBytesPerSecond={10} />);
    const line = container.querySelector('line');
    expect(Number(line?.getAttribute('y1'))).toBeCloseTo(0, 5);
    const points = container.querySelector('polyline')?.getAttribute('points') ?? '';
    // 5 of 10 → y = 22.
    expect(points).toContain(',22');
  });

  it('draws no polyline without samples', () => {
    const { container } = render(<SpeedCurve samples={[]} averageBytesPerSecond={null} />);
    expect(container.querySelector('svg')).not.toBeNull();
    expect(container.querySelector('polyline')).toBeNull();
    expect(container.querySelector('line')).toBeNull();
  });

  it('survives all-zero samples without dividing by zero', () => {
    const { container } = render(<SpeedCurve samples={[0, 0, 0]} averageBytesPerSecond={0} />);
    const points = container.querySelector('polyline')?.getAttribute('points') ?? '';
    expect(points).not.toContain('NaN');
  });
});
