// ---------------------------------------------------------------------------
// SyncVault — the project's own addresses
// ---------------------------------------------------------------------------
// The one place that names the project site and repository (review
// 2026-11-12 #83: the About tab linked to hosts the project does not use).
// `project-links.spec.ts` fails on a renderer file that spells either out.
// ---------------------------------------------------------------------------

/** The project website (also the update feed's host). */
export const PROJECT_WEBSITE_URL = 'https://syncvault.mr-development.de/';

/** Installers, checksums and the certificate guide. */
export const PROJECT_DOWNLOAD_URL = `${PROJECT_WEBSITE_URL}download.html`;

/** The current user manual, kept with each release. */
export const PROJECT_HELP_URL = `${PROJECT_WEBSITE_URL}hilfe.html`;

/** The source repository. */
export const PROJECT_REPO_URL = 'https://github.com/phash/SyncVault';

/** Release notes of `version` (without the leading `v`). */
export function projectReleaseUrl(version: string): string {
  return `${PROJECT_REPO_URL}/releases/tag/v${version}`;
}

/** Where the "report a problem" dialog posts its error report. */
export const PROJECT_REPORT_URL = `${PROJECT_WEBSITE_URL}api/report`;

/** The privacy statement (its "Fehlerberichte aus der App" section). */
export const PROJECT_PRIVACY_URL = `${PROJECT_WEBSITE_URL}datenschutz.html`;
