// ---------------------------------------------------------------------------
// SyncVault — PWA Web App Manifest builder
// ---------------------------------------------------------------------------

const ICON_192_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">
  <rect width="192" height="192" rx="32" fill="#1a3356"/>
  <text x="96" y="128" font-size="100" text-anchor="middle" fill="#4a9eff" font-family="system-ui,sans-serif" font-weight="700">S</text>
</svg>`;

const ICON_512_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="80" fill="#1a3356"/>
  <text x="256" y="340" font-size="260" text-anchor="middle" fill="#4a9eff" font-family="system-ui,sans-serif" font-weight="700">S</text>
</svg>`;

export function buildManifest(): Record<string, unknown> {
  return {
    name: 'SyncVault Companion',
    short_name: 'SyncVault',
    description: 'SyncVault backup status and job control',
    start_url: '/companion',
    display: 'standalone',
    background_color: '#0d1f35',
    theme_color: '#1a1a2e',
    lang: 'en',
    icons: [
      {
        src: 'data:image/svg+xml,' + encodeURIComponent(ICON_192_SVG),
        sizes: '192x192',
        type: 'image/svg+xml',
        purpose: 'any maskable',
      },
      {
        src: 'data:image/svg+xml,' + encodeURIComponent(ICON_512_SVG),
        sizes: '512x512',
        type: 'image/svg+xml',
        purpose: 'any maskable',
      },
    ],
    categories: ['utilities', 'productivity'],
    shortcuts: [
      {
        name: 'View Jobs',
        url: '/companion',
        description: 'View all sync jobs',
      },
    ],
  };
}
