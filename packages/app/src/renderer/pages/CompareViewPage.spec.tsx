// ---------------------------------------------------------------------------
// SyncVault — CompareViewPage tests
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import i18n from '../i18n/index.js';
import { NavigationProvider } from '../context/NavigationContext.js';
import { CompareViewPage, buildTree, flattenTree, planToEntries } from './CompareViewPage.js';
import type { SyncPlan } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Test wrapper
// ---------------------------------------------------------------------------

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <NavigationProvider initialPage="compare-view" initialParams={{ jobId: 'job-1' }}>
        {children}
      </NavigationProvider>
    </I18nextProvider>
  );
}

// ---------------------------------------------------------------------------
// Sample data
// ---------------------------------------------------------------------------

const samplePlan: SyncPlan = {
  toCopy: [
    {
      type: 'copy',
      sourcePath: 'docs/report.pdf',
      destPath: 'docs/report.pdf',
      fileInfo: { relativePath: 'docs/report.pdf', size: 204800, mtime: 1700000000000 },
    },
    {
      type: 'copy',
      sourcePath: 'images/photo.jpg',
      destPath: 'images/photo.jpg',
      fileInfo: { relativePath: 'images/photo.jpg', size: 1048576, mtime: 1700000100000 },
    },
  ],
  toDelete: [
    {
      type: 'delete',
      destPath: 'old/obsolete.txt',
      fileInfo: { relativePath: 'old/obsolete.txt', size: 1024, mtime: 1699000000000 },
    },
  ],
  toSkip: [
    {
      type: 'copy',
      sourcePath: 'readme.md',
      destPath: 'readme.md',
      fileInfo: { relativePath: 'readme.md', size: 512, mtime: 1699500000000 },
    },
  ],
  conflicts: [
    {
      type: 'conflict',
      sourcePath: 'config.json',
      destPath: 'config.json',
      fileInfo: { relativePath: 'config.json', size: 256, mtime: 1700000200000 },
      conflictInfo: {
        sourceInfo: { relativePath: 'config.json', size: 256, mtime: 1700000200000 },
        destInfo: { relativePath: 'config.json', size: 300, mtime: 1700000300000 },
      },
    },
  ],
};

// ---------------------------------------------------------------------------
// Helper function tests (unit tests — no DOM)
// ---------------------------------------------------------------------------

describe('buildTree', () => {
  it('should build a tree from flat file entries', () => {
    const entries = [
      { path: 'docs/a.txt', status: 'new' as const, size: 100, mtime: 1000 },
      { path: 'docs/b.txt', status: 'modified' as const, size: 200, mtime: 2000 },
      { path: 'readme.md', status: 'unchanged' as const, size: 50, mtime: 500 },
    ];

    const tree = buildTree(entries);

    // Root level: docs/ directory + readme.md file
    expect(tree.length).toBe(2);

    const docsDir = tree.find((n) => n.name === 'docs');
    expect(docsDir).toBeDefined();
    expect(docsDir!.isDirectory).toBe(true);
    expect(docsDir!.children.length).toBe(2);

    const readme = tree.find((n) => n.name === 'readme.md');
    expect(readme).toBeDefined();
    expect(readme!.isDirectory).toBe(false);
    expect(readme!.status).toBe('unchanged');
  });

  it('should handle deeply nested paths', () => {
    const entries = [
      { path: 'a/b/c/file.txt', status: 'new' as const, size: 100, mtime: 1000 },
    ];

    const tree = buildTree(entries);
    expect(tree.length).toBe(1);
    expect(tree[0]!.name).toBe('a');
    expect(tree[0]!.children[0]!.name).toBe('b');
    expect(tree[0]!.children[0]!.children[0]!.name).toBe('c');
    expect(tree[0]!.children[0]!.children[0]!.children[0]!.name).toBe('file.txt');
  });

  it('should return empty array for no entries', () => {
    expect(buildTree([])).toEqual([]);
  });
});

describe('flattenTree', () => {
  it('should flatten expanded directory nodes', () => {
    const tree = buildTree([
      { path: 'docs/a.txt', status: 'new' as const, size: 100, mtime: 1000 },
      { path: 'docs/b.txt', status: 'modified' as const, size: 200, mtime: 2000 },
    ]);

    const flat = flattenTree(tree);
    // docs/ (expanded by default) + a.txt + b.txt
    expect(flat.length).toBe(3);
    expect(flat[0]!.name).toBe('docs');
    expect(flat[1]!.name).toBe('a.txt');
    expect(flat[2]!.name).toBe('b.txt');
  });

  it('should hide children of collapsed directories', () => {
    const tree = buildTree([
      { path: 'docs/a.txt', status: 'new' as const, size: 100, mtime: 1000 },
    ]);

    // Collapse the directory
    tree[0]!.expanded = false;

    const flat = flattenTree(tree);
    expect(flat.length).toBe(1);
    expect(flat[0]!.name).toBe('docs');
  });
});

describe('planToEntries', () => {
  it('should convert a SyncPlan to source and dest entry lists', () => {
    const { sourceEntries, destEntries } = planToEntries(samplePlan);

    // toCopy contributes to both source (new) and dest (modified)
    expect(sourceEntries.filter((e) => e.status === 'new').length).toBe(2);
    expect(destEntries.filter((e) => e.status === 'modified').length).toBe(2);

    // toDelete contributes only to dest (deleted)
    expect(destEntries.filter((e) => e.status === 'deleted').length).toBe(1);

    // toSkip contributes to both as unchanged
    expect(sourceEntries.filter((e) => e.status === 'unchanged').length).toBe(1);
    expect(destEntries.filter((e) => e.status === 'unchanged').length).toBe(1);

    // conflicts contribute to both as conflict
    expect(sourceEntries.filter((e) => e.status === 'conflict').length).toBe(1);
    expect(destEntries.filter((e) => e.status === 'conflict').length).toBe(1);
  });

  it('should handle empty plan', () => {
    const emptyPlan: SyncPlan = { toCopy: [], toDelete: [], toSkip: [], conflicts: [] };
    const { sourceEntries, destEntries } = planToEntries(emptyPlan);
    expect(sourceEntries.length).toBe(0);
    expect(destEntries.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Component tests
// ---------------------------------------------------------------------------

describe('CompareViewPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('should render loading state initially', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));

    render(<CompareViewPage />, { wrapper: Wrapper });

    expect(screen.getByText(/Lade Vergleich/i)).toBeInTheDocument();
  });

  it('should render error state when service is unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByText(/Service nicht erreichbar/i)).toBeInTheDocument();
  });

  it('should render the compare view title after loading', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(samplePlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    expect(await screen.findByText('Vergleichsansicht')).toBeInTheDocument();
  });

  it('should render source and destination panels', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(samplePlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    await screen.findByText('Vergleichsansicht');

    expect(screen.getByText('Quelle')).toBeInTheDocument();
    expect(screen.getByText('Ziel')).toBeInTheDocument();
  });

  it('should render tree items with ARIA tree roles', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(samplePlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    await screen.findByText('Vergleichsansicht');

    // Should have two tree elements (source + destination)
    const trees = screen.getAllByRole('tree');
    expect(trees.length).toBe(2);

    // Should have treeitem elements
    const treeItems = screen.getAllByRole('treeitem');
    expect(treeItems.length).toBeGreaterThan(0);
  });

  it('should render file status legend', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(samplePlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    await screen.findByText('Vergleichsansicht');

    expect(screen.getByText('Neu')).toBeInTheDocument();
    expect(screen.getAllByText('Ge\u00e4ndert').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Gel\u00f6scht').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Unver\u00e4ndert').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Konflikt').length).toBeGreaterThan(0);
  });

  it('should render the summary bar with action counts', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(samplePlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    await screen.findByText('Vergleichsansicht');

    const summary = screen.getByTestId('compare-summary');
    expect(summary).toBeInTheDocument();
    // Should contain the copy count
    expect(summary.textContent).toContain('2');
  });

  it('should have a Start Sync button', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(samplePlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    await screen.findByText('Vergleichsansicht');

    expect(screen.getByText('Synchronisation starten')).toBeInTheDocument();
  });

  it('should have a Cancel button', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(samplePlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    await screen.findByText('Vergleichsansicht');

    expect(screen.getByText('Abbrechen')).toBeInTheDocument();
  });

  it('should toggle file exclusion when checkbox is clicked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(samplePlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    await screen.findByText('Vergleichsansicht');

    // Find checkboxes for file inclusion
    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes.length).toBeGreaterThan(0);

    // All should be checked initially
    const firstCheckbox = checkboxes[0]!;
    expect(firstCheckbox).toBeChecked();

    // Click to uncheck
    fireEvent.click(firstCheckbox);

    // Should now be unchecked
    expect(firstCheckbox).not.toBeChecked();
  });

  it('should handle keyboard navigation in tree (arrow keys)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(samplePlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    await screen.findByText('Vergleichsansicht');

    const trees = screen.getAllByRole('tree');
    const sourceTree = trees[0]!;

    // Focus the tree
    fireEvent.focus(sourceTree);

    // Arrow down should move focus
    fireEvent.keyDown(sourceTree, { key: 'ArrowDown' });
    fireEvent.keyDown(sourceTree, { key: 'ArrowDown' });

    // Home should go to first item
    fireEvent.keyDown(sourceTree, { key: 'Home' });

    // End should go to last item
    fireEvent.keyDown(sourceTree, { key: 'End' });

    // These keyboard events should not throw errors
    expect(sourceTree).toBeInTheDocument();
  });

  it('should handle space key to toggle file selection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(samplePlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    await screen.findByText('Vergleichsansicht');

    const trees = screen.getAllByRole('tree');
    const sourceTree = trees[0]!;

    // Focus the tree
    fireEvent.focus(sourceTree);

    // Navigate to a file node (skip directories)
    fireEvent.keyDown(sourceTree, { key: 'ArrowDown' });
    fireEvent.keyDown(sourceTree, { key: 'ArrowDown' });

    // Space to toggle selection
    fireEvent.keyDown(sourceTree, { key: ' ' });

    // Should not throw
    expect(sourceTree).toBeInTheDocument();
  });

  it('should show disabled Start Sync button when no actions', async () => {
    const emptyPlan: SyncPlan = { toCopy: [], toDelete: [], toSkip: [], conflicts: [] };

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(emptyPlan),
      }),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    await screen.findByText('Vergleichsansicht');

    const syncButton = screen.getByText('Synchronisation starten');
    expect(syncButton).toBeDisabled();
  });

  it('should render aria-busy on loading state', () => {
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})));

    render(<CompareViewPage />, { wrapper: Wrapper });

    const page = screen.getByTestId('page-compare');
    expect(page.getAttribute('aria-busy')).toBe('true');
  });

  it('should have retry button on error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('Network error')),
    );

    render(<CompareViewPage />, { wrapper: Wrapper });

    const retryButton = await screen.findByText('Erneut versuchen');
    expect(retryButton).toBeInTheDocument();
  });
});
