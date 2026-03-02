import { describe, it, expect } from 'vitest';
import { WORKFLOW_TEMPLATES } from './templates.js';

describe('WORKFLOW_TEMPLATES', () => {
  it('has at least 5 templates', () => {
    expect(WORKFLOW_TEMPLATES.length).toBeGreaterThanOrEqual(5);
  });

  it('all templates have valid i18n keys', () => {
    for (const tmpl of WORKFLOW_TEMPLATES) {
      expect(tmpl.nameKey).toMatch(/^wizard\./);
      expect(tmpl.descriptionKey).toMatch(/^wizard\./);
    }
  });

  it('all edges reference valid step indices', () => {
    for (const tmpl of WORKFLOW_TEMPLATES) {
      for (const edge of tmpl.edges) {
        expect(edge.fromIndex).toBeLessThan(tmpl.steps.length);
        expect(edge.toIndex).toBeLessThan(tmpl.steps.length);
        expect(edge.fromIndex).toBeGreaterThanOrEqual(0);
        expect(edge.toIndex).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('all steps have valid categories', () => {
    const validCategories = ['source', 'action', 'destination'];
    for (const tmpl of WORKFLOW_TEMPLATES) {
      for (const step of tmpl.steps) {
        expect(validCategories).toContain(step.category);
      }
    }
  });

  it('blank template has no steps or edges', () => {
    const blank = WORKFLOW_TEMPLATES.find((t) => t.id === 'blank');
    expect(blank).toBeDefined();
    expect(blank!.steps).toHaveLength(0);
    expect(blank!.edges).toHaveLength(0);
  });

  it('all templates have unique ids', () => {
    const ids = WORKFLOW_TEMPLATES.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
