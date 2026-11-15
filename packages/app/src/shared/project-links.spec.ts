// ---------------------------------------------------------------------------
// SyncVault — the app links only to the project's own site and repository
// ---------------------------------------------------------------------------
// Review 2026-11-12 #83: the About tab linked to syncvault.app and
// github.com/syncvault/syncvault — hosts the project does not use. A user
// looking for a manual or an installer left for whoever holds those names.
// Every project link now comes from `project-links.ts`.
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  PROJECT_DOWNLOAD_URL,
  PROJECT_HELP_URL,
  PROJECT_PRIVACY_URL,
  PROJECT_REPO_URL,
  PROJECT_WEBSITE_URL,
  projectReleaseUrl,
} from './project-links.js';

const SRC_DIR = path.resolve(__dirname, '..');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(name) && !/\.spec\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

describe('project links (#83)', () => {
  it('point to the project site and repository', () => {
    expect(PROJECT_WEBSITE_URL).toBe('https://syncvault.mr-development.de/');
    expect(PROJECT_DOWNLOAD_URL).toBe('https://syncvault.mr-development.de/download.html');
    expect(PROJECT_HELP_URL).toBe('https://syncvault.mr-development.de/hilfe.html');
    expect(PROJECT_PRIVACY_URL).toBe('https://syncvault.mr-development.de/datenschutz.html');
    expect(PROJECT_REPO_URL).toBe('https://github.com/phash/SyncVault');
    expect(projectReleaseUrl('0.10.9')).toBe(
      'https://github.com/phash/SyncVault/releases/tag/v0.10.9',
    );
  });

  it('no source file names a foreign "SyncVault" host', () => {
    const offenders = sourceFiles(SRC_DIR).filter((file) =>
      /\/\/(www\.)?syncvault\.app\b|github\.com\/syncvault\b/i.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  it('the renderer takes the project site and repository from project-links.ts', () => {
    const offenders = sourceFiles(path.join(SRC_DIR, 'renderer')).filter((file) =>
      /mr-development\.de|github\.com\//.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});
