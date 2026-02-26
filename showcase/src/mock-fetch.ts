// ---------------------------------------------------------------------------
// SyncVault Showcase — Mock fetch interceptor
// ---------------------------------------------------------------------------
// Intercepts all fetch calls to localhost:7432 and returns realistic mock data.
// ---------------------------------------------------------------------------

const BASE = 'http://localhost:7432';

const now = Date.now();
const hour = 3600_000;
const day = 24 * hour;

// -- Mock Jobs ----------------------------------------------------------------

const jobs = [
  {
    id: 'job-foto',
    name: 'Foto-Backup',
    description: 'Sichert alle Fotos aus dem Bilder-Ordner auf die externe Festplatte.',
    type: 'backup',
    source: { type: 'local', path: 'C:\\Users\\Max\\Bilder' },
    destination: { type: 'local', path: 'E:\\Backup\\Fotos' },
    triggers: [
      { type: 'schedule', cron: '0 2 * * *' },
      { type: 'drive-connect' },
    ],
    filters: {
      include: ['*.jpg', '*.png', '*.raw', '*.heic'],
      exclude: ['Thumbs.db', '.picasa*'],
      includeHidden: false,
    },
    options: {
      conflictStrategy: 'newer-wins',
      retryCount: 3,
      retryDelayMs: 5000,
      versionBackup: true,
      deleteOrphans: false,
    },
    enabled: true,
    createdAt: now - 30 * day,
    updatedAt: now - 2 * day,
  },
  {
    id: 'job-docs',
    name: 'Dokumente Sync',
    description: 'Bidirektionale Synchronisation der Dokumente mit dem NAS.',
    type: 'sync-two',
    source: { type: 'local', path: 'C:\\Users\\Max\\Dokumente' },
    destination: {
      type: 'sftp',
      host: 'nas.local',
      port: 22,
      username: 'max',
      path: '/volume1/docs',
    },
    triggers: [{ type: 'file-watcher', debounceMs: 2000 }],
    filters: {
      include: [],
      exclude: ['~$*', '*.tmp'],
      includeHidden: false,
    },
    options: {
      conflictStrategy: 'newer-wins',
      retryCount: 2,
      retryDelayMs: 3000,
      versionBackup: false,
      deleteOrphans: true,
    },
    enabled: true,
    createdAt: now - 20 * day,
    updatedAt: now - 1 * day,
  },
  {
    id: 'job-musik',
    name: 'Musik-Backup',
    description: 'Sichert die Musiksammlung auf den FTP-Server.',
    type: 'backup',
    source: { type: 'local', path: 'D:\\Musik' },
    destination: {
      type: 'ftp',
      host: 'ftp.beispiel.de',
      port: 21,
      username: 'backup',
      password: '***',
      path: '/musik-backup',
      secure: true,
    },
    triggers: [{ type: 'schedule', cron: '0 3 * * 0' }],
    filters: {
      include: ['*.mp3', '*.flac', '*.ogg'],
      exclude: [],
      includeHidden: false,
    },
    options: {
      conflictStrategy: 'source-wins',
      retryCount: 5,
      retryDelayMs: 10000,
      versionBackup: false,
      deleteOrphans: false,
    },
    enabled: true,
    createdAt: now - 15 * day,
    updatedAt: now - 5 * day,
  },
  {
    id: 'job-server',
    name: 'Server-Backup',
    description: 'Naechtliches Backup der Server-Konfiguration.',
    type: 'sync-one',
    source: { type: 'local', path: 'C:\\Server\\config' },
    destination: { type: 'local', path: 'E:\\Backup\\Server' },
    triggers: [{ type: 'schedule', cron: '0 1 * * *' }, { type: 'manual' }],
    filters: {
      include: [],
      exclude: ['*.log', 'temp/'],
      includeHidden: true,
    },
    options: {
      conflictStrategy: 'source-wins',
      retryCount: 3,
      retryDelayMs: 5000,
      versionBackup: true,
      deleteOrphans: true,
    },
    enabled: false,
    createdAt: now - 10 * day,
    updatedAt: now - 3 * day,
  },
];

// -- Mock Runs ----------------------------------------------------------------

const runs = [
  {
    id: 'run-001',
    jobId: 'job-foto',
    status: 'success',
    startedAt: now - 2 * hour,
    finishedAt: now - 2 * hour + 120_000,
    filesScanned: 1523,
    filesCopied: 47,
    filesDeleted: 0,
    filesSkipped: 1476,
    bytesTotal: 312_000_000,
    errorMessage: null,
  },
  {
    id: 'run-002',
    jobId: 'job-docs',
    status: 'success',
    startedAt: now - 4 * hour,
    finishedAt: now - 4 * hour + 45_000,
    filesScanned: 892,
    filesCopied: 12,
    filesDeleted: 3,
    filesSkipped: 877,
    bytesTotal: 45_000_000,
    errorMessage: null,
  },
  {
    id: 'run-003',
    jobId: 'job-musik',
    status: 'error',
    startedAt: now - 8 * hour,
    finishedAt: now - 8 * hour + 30_000,
    filesScanned: 234,
    filesCopied: 15,
    filesDeleted: 0,
    filesSkipped: 219,
    bytesTotal: 890_000_000,
    errorMessage: 'FTP-Verbindung unterbrochen: Zeitüberschreitung nach 30 Sekunden.',
  },
  {
    id: 'run-004',
    jobId: 'job-foto',
    status: 'warning',
    startedAt: now - 1 * day - 2 * hour,
    finishedAt: now - 1 * day - 2 * hour + 180_000,
    filesScanned: 1520,
    filesCopied: 1520,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 8_500_000_000,
    errorMessage: null,
  },
  {
    id: 'run-005',
    jobId: 'job-docs',
    status: 'success',
    startedAt: now - 1 * day,
    finishedAt: now - 1 * day + 20_000,
    filesScanned: 890,
    filesCopied: 5,
    filesDeleted: 1,
    filesSkipped: 884,
    bytesTotal: 12_000_000,
    errorMessage: null,
  },
  {
    id: 'run-006',
    jobId: 'job-server',
    status: 'running',
    startedAt: now - 300_000,
    finishedAt: null,
    filesScanned: 456,
    filesCopied: 123,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 67_000_000,
    errorMessage: null,
  },
  {
    id: 'run-007',
    jobId: 'job-foto',
    status: 'cancelled',
    startedAt: now - 2 * day,
    finishedAt: now - 2 * day + 10_000,
    filesScanned: 100,
    filesCopied: 3,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 5_000_000,
    errorMessage: null,
  },
  {
    id: 'run-008',
    jobId: 'job-musik',
    status: 'success',
    startedAt: now - 3 * day,
    finishedAt: now - 3 * day + 600_000,
    filesScanned: 4500,
    filesCopied: 4500,
    filesDeleted: 0,
    filesSkipped: 0,
    bytesTotal: 35_000_000_000,
    errorMessage: null,
  },
];

// -- Mock Settings ------------------------------------------------------------

const settings: Record<string, string> = {
  language: 'de',
  theme: 'system',
  autostart: 'true',
  enableToast: 'true',
  enableEmail: 'false',
  smtpHost: '',
  smtpPort: '587',
  smtpUser: '',
  smtpPassword: '',
  emailRecipient: '',
  undoAgeLimitDays: '30',
  undoSizeLimitMb: '1024',
};

// -- Mock Undo Items ----------------------------------------------------------

const undoItems = [
  {
    id: 'undo-001',
    runId: 'run-001',
    originalPath: 'C:\\Users\\Max\\Bilder\\Urlaub2025\\IMG_0042.jpg',
    backupPath: 'E:\\Backup\\Fotos\\.sv-undo\\IMG_0042.jpg.bak',
    action: 'overwrite' as const,
    size: 4_500_000,
    expiresAt: now + 25 * day,
  },
  {
    id: 'undo-002',
    runId: 'run-002',
    originalPath: 'C:\\Users\\Max\\Dokumente\\Bericht_Q4.docx',
    backupPath: 'E:\\Backup\\Docs\\.sv-undo\\Bericht_Q4.docx.bak',
    action: 'overwrite' as const,
    size: 890_000,
    expiresAt: now + 20 * day,
  },
  {
    id: 'undo-003',
    runId: 'run-005',
    originalPath: 'C:\\Users\\Max\\Dokumente\\Alte_Notizen.txt',
    backupPath: 'E:\\Backup\\Docs\\.sv-undo\\Alte_Notizen.txt.bak',
    action: 'delete' as const,
    size: 12_000,
    expiresAt: now + 18 * day,
  },
];

// -- Mock SyncPlan (Compare View) ---------------------------------------------

const syncPlan = {
  toCopy: [
    {
      type: 'copy' as const,
      sourcePath: 'fotos/urlaub/IMG_001.jpg',
      destPath: 'fotos/urlaub/IMG_001.jpg',
      fileInfo: { relativePath: 'fotos/urlaub/IMG_001.jpg', size: 4_200_000, mtime: now - 1 * hour },
    },
    {
      type: 'copy' as const,
      sourcePath: 'fotos/urlaub/IMG_002.jpg',
      destPath: 'fotos/urlaub/IMG_002.jpg',
      fileInfo: { relativePath: 'fotos/urlaub/IMG_002.jpg', size: 3_800_000, mtime: now - 2 * hour },
    },
    {
      type: 'copy' as const,
      sourcePath: 'dokumente/bericht.pdf',
      destPath: 'dokumente/bericht.pdf',
      fileInfo: { relativePath: 'dokumente/bericht.pdf', size: 1_200_000, mtime: now - 3 * hour },
    },
    {
      type: 'copy' as const,
      sourcePath: 'fotos/portrait/foto_neu.png',
      destPath: 'fotos/portrait/foto_neu.png',
      fileInfo: { relativePath: 'fotos/portrait/foto_neu.png', size: 5_600_000, mtime: now - 30 * 60_000 },
    },
    {
      type: 'copy' as const,
      sourcePath: 'musik/album/track01.flac',
      destPath: 'musik/album/track01.flac',
      fileInfo: { relativePath: 'musik/album/track01.flac', size: 42_000_000, mtime: now - 5 * hour },
    },
  ],
  toDelete: [
    {
      type: 'delete' as const,
      destPath: 'temp/cache_old.dat',
      fileInfo: { relativePath: 'temp/cache_old.dat', size: 500_000, mtime: now - 10 * day },
    },
    {
      type: 'delete' as const,
      destPath: 'dokumente/entwurf_alt.docx',
      fileInfo: { relativePath: 'dokumente/entwurf_alt.docx', size: 340_000, mtime: now - 7 * day },
    },
    {
      type: 'delete' as const,
      destPath: 'logs/debug_2025.log',
      fileInfo: { relativePath: 'logs/debug_2025.log', size: 12_000_000, mtime: now - 15 * day },
    },
  ],
  toSkip: [
    {
      type: 'copy' as const,
      sourcePath: 'fotos/urlaub/IMG_000.jpg',
      fileInfo: { relativePath: 'fotos/urlaub/IMG_000.jpg', size: 3_100_000, mtime: now - 5 * day },
    },
    {
      type: 'copy' as const,
      sourcePath: 'dokumente/readme.txt',
      fileInfo: { relativePath: 'dokumente/readme.txt', size: 2_400, mtime: now - 20 * day },
    },
    {
      type: 'copy' as const,
      sourcePath: 'dokumente/lizenz.pdf',
      fileInfo: { relativePath: 'dokumente/lizenz.pdf', size: 98_000, mtime: now - 30 * day },
    },
    {
      type: 'copy' as const,
      sourcePath: 'config/settings.json',
      fileInfo: { relativePath: 'config/settings.json', size: 1_200, mtime: now - 12 * day },
    },
  ],
  conflicts: [
    {
      type: 'conflict' as const,
      sourcePath: 'fotos/portrait/profilbild.jpg',
      fileInfo: { relativePath: 'fotos/portrait/profilbild.jpg', size: 2_100_000, mtime: now - 1 * hour },
      conflictInfo: {
        sourceInfo: { relativePath: 'fotos/portrait/profilbild.jpg', size: 2_100_000, mtime: now - 1 * hour },
        destInfo: { relativePath: 'fotos/portrait/profilbild.jpg', size: 1_900_000, mtime: now - 2 * hour },
      },
    },
    {
      type: 'conflict' as const,
      sourcePath: 'dokumente/notizen.md',
      fileInfo: { relativePath: 'dokumente/notizen.md', size: 45_000, mtime: now - 30 * 60_000 },
      conflictInfo: {
        sourceInfo: { relativePath: 'dokumente/notizen.md', size: 45_000, mtime: now - 30 * 60_000 },
        destInfo: { relativePath: 'dokumente/notizen.md', size: 42_000, mtime: now - 45 * 60_000 },
      },
    },
    {
      type: 'conflict' as const,
      sourcePath: 'config/app.conf',
      fileInfo: { relativePath: 'config/app.conf', size: 3_200, mtime: now - 2 * hour },
      conflictInfo: {
        sourceInfo: { relativePath: 'config/app.conf', size: 3_200, mtime: now - 2 * hour },
        destInfo: { relativePath: 'config/app.conf', size: 3_000, mtime: now - 3 * hour },
      },
    },
  ],
};

// -- Route matching -----------------------------------------------------------

function matchRoute(
  url: string,
): { data: unknown; status: number } {
  const path = url.replace(BASE, '');
  const cleanPath = path.split('?')[0]!;

  // GET /api/jobs
  if (cleanPath === '/api/jobs') {
    return { data: jobs, status: 200 };
  }

  // GET /api/jobs/:id/compare
  const compareMatch = cleanPath.match(/^\/api\/jobs\/([^/]+)\/compare$/);
  if (compareMatch) {
    return { data: syncPlan, status: 200 };
  }

  // POST /api/jobs/:id/run
  const runMatch = cleanPath.match(/^\/api\/jobs\/([^/]+)\/run$/);
  if (runMatch) {
    return { data: { runId: 'run-new-' + Date.now() }, status: 200 };
  }

  // GET /api/jobs/:id
  const jobMatch = cleanPath.match(/^\/api\/jobs\/([^/]+)$/);
  if (jobMatch) {
    const job = jobs.find((j) => j.id === jobMatch[1]);
    if (job) return { data: job, status: 200 };
    return { data: { error: 'Not found' }, status: 404 };
  }

  // GET /api/runs
  if (cleanPath === '/api/runs') {
    return { data: runs, status: 200 };
  }

  // GET /api/settings
  if (cleanPath === '/api/settings') {
    return { data: settings, status: 200 };
  }

  // PATCH /api/settings
  if (cleanPath === '/api/settings') {
    return { data: undefined, status: 204 };
  }

  // GET /api/undo
  if (cleanPath === '/api/undo') {
    return { data: undoItems, status: 200 };
  }

  // POST /api/undo/:id/restore
  const undoRestoreMatch = cleanPath.match(/^\/api\/undo\/([^/]+)\/restore$/);
  if (undoRestoreMatch) {
    return { data: undefined, status: 204 };
  }

  // Default
  return { data: { message: 'OK' }, status: 200 };
}

// -- Install global fetch mock ------------------------------------------------

const originalFetch = window.fetch.bind(window);

window.fetch = async function mockFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

  if (url.startsWith(BASE)) {
    // Simulate short network delay
    await new Promise((r) => setTimeout(r, 80));

    const { data, status } = matchRoute(url);

    if (status === 204 || data === undefined) {
      return new Response(null, { status: 204, statusText: 'No Content' });
    }

    return new Response(JSON.stringify(data), {
      status,
      statusText: 'OK',
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Pass through all other requests
  return originalFetch(input, init);
};

// -- Mock WebSocket (no-op) ---------------------------------------------------

const OriginalWebSocket = window.WebSocket;

class MockWebSocket extends EventTarget {
  readyState = 1; // OPEN
  url: string;
  protocol = '';
  bufferedAmount = 0;
  extensions = '';
  binaryType: BinaryType = 'blob';

  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(url: string | URL, _protocols?: string | string[]) {
    super();
    this.url = typeof url === 'string' ? url : url.href;

    // Simulate successful connection
    setTimeout(() => {
      const event = new Event('open');
      this.onopen?.(event);
      this.dispatchEvent(event);
    }, 50);
  }

  send(_data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    // No-op
  }

  close(_code?: number, _reason?: string): void {
    this.readyState = 3;
  }
}

// Only mock if targeting localhost:7432
(window as unknown as Record<string, unknown>).WebSocket = class extends MockWebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    const urlStr = typeof url === 'string' ? url : url.href;
    if (urlStr.includes('localhost:7432')) {
      super(url, protocols);
    } else {
      return new OriginalWebSocket(url, protocols) as unknown as MockWebSocket;
    }
  }
} as unknown as typeof WebSocket;

// -- Mock window.syncvault (Electron preload API) -----------------------------

(window as unknown as Record<string, unknown>).syncvault = {
  service: {
    getStatus: async () => 'running' as const,
    start: async () => {},
    stop: async () => {},
    restart: async () => {},
  },
};

export {};
