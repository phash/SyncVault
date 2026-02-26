// ---------------------------------------------------------------------------
// SyncVault — OneDriveFileSystemAdapter (Microsoft Graph API)
// ---------------------------------------------------------------------------

import { posix } from 'node:path';
import type { FileSystemAdapter, FileEntry, FileStat } from './file-system-adapter.js';
import { CloudStorageError } from '../models/errors.js';

export interface OneDriveAdapterConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  driveId: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}

interface GraphDriveItem {
  id: string;
  name: string;
  size?: number;
  lastModifiedDateTime?: string;
  folder?: { childCount: number };
  file?: { mimeType: string };
}

interface GraphListResponse {
  value: GraphDriveItem[];
  '@odata.nextLink'?: string;
}

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';

/**
 * FileSystemAdapter backed by OneDrive via the Microsoft Graph API.
 *
 * Uses plain `fetch` — no heavy SDK required. OAuth2 tokens are automatically
 * refreshed when they expire.
 *
 * Callers **must** invoke `connect()` before any other method.
 */
export class OneDriveFileSystemAdapter implements FileSystemAdapter {
  private config: OneDriveAdapterConfig;
  private accessToken: string | null = null;
  private tokenExpiresAt = 0;

  constructor(config: OneDriveAdapterConfig) {
    this.config = config;
  }

  // ── Connection lifecycle ──────────────────────────────────────────────────

  async connect(): Promise<void> {
    await this.ensureToken();
  }

  disconnect(): void {
    this.accessToken = null;
    this.tokenExpiresAt = 0;
  }

  // ── FileSystemAdapter implementation ──────────────────────────────────────

  async list(dirPath: string): Promise<FileEntry[]> {
    const entries: FileEntry[] = [];
    let url = this.childrenUrl(dirPath);

    try {
      do {
        const response = await this.graphGet<GraphListResponse>(url);
        for (const item of response.value) {
          entries.push({
            name: item.name,
            isDirectory: item.folder !== undefined,
            size: item.size ?? 0,
            mtime: item.lastModifiedDateTime
              ? new Date(item.lastModifiedDateTime).getTime()
              : 0,
          });
        }
        url = response['@odata.nextLink'] ?? '';
      } while (url);
    } catch (err) {
      if (err instanceof CloudStorageError) throw err;
      throw new CloudStorageError(
        'OneDrive',
        'list',
        err instanceof Error ? err.message : String(err),
      );
    }

    return entries;
  }

  async read(filePath: string): Promise<Buffer> {
    const url = this.itemUrl(filePath) + '/content';
    try {
      await this.ensureToken();
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${this.accessToken!}` },
        redirect: 'follow',
      });

      if (!response.ok) {
        throw new CloudStorageError(
          'OneDrive',
          'read',
          `HTTP ${response.status}: ${response.statusText}`,
        );
      }

      const arrayBuffer = await response.arrayBuffer();
      return Buffer.from(arrayBuffer);
    } catch (err) {
      if (err instanceof CloudStorageError) throw err;
      throw new CloudStorageError(
        'OneDrive',
        'read',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async write(filePath: string, content: Buffer): Promise<void> {
    // Ensure parent directory exists.
    const dir = posix.dirname(filePath);
    if (dir && dir !== '.' && dir !== '/') {
      await this.mkdir(dir);
    }

    const url = this.itemUrl(filePath) + '/content';
    try {
      await this.ensureToken();
      const response = await fetch(url, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${this.accessToken!}`,
          'Content-Type': 'application/octet-stream',
        },
        body: content,
      });

      if (!response.ok) {
        throw new CloudStorageError(
          'OneDrive',
          'write',
          `HTTP ${response.status}: ${response.statusText}`,
        );
      }
    } catch (err) {
      if (err instanceof CloudStorageError) throw err;
      throw new CloudStorageError(
        'OneDrive',
        'write',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async delete(filePath: string): Promise<void> {
    const url = this.itemUrl(filePath);
    try {
      await this.ensureToken();
      const response = await fetch(url, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${this.accessToken!}` },
      });

      if (!response.ok && response.status !== 404) {
        throw new CloudStorageError(
          'OneDrive',
          'delete',
          `HTTP ${response.status}: ${response.statusText}`,
        );
      }
    } catch (err) {
      if (err instanceof CloudStorageError) throw err;
      throw new CloudStorageError(
        'OneDrive',
        'delete',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async stat(filePath: string): Promise<FileStat | null> {
    const url = this.itemUrl(filePath);
    try {
      const item = await this.graphGet<GraphDriveItem>(url);
      return {
        size: item.size ?? 0,
        mtime: item.lastModifiedDateTime
          ? new Date(item.lastModifiedDateTime).getTime()
          : 0,
        isDirectory: item.folder !== undefined,
      };
    } catch {
      return null;
    }
  }

  async mkdir(dirPath: string): Promise<void> {
    const segments = this.normalizePath(dirPath).split('/').filter(Boolean);
    let currentPath = '';

    for (const segment of segments) {
      const parentUrl = currentPath
        ? this.childrenUrl(currentPath)
        : `${GRAPH_BASE}/drives/${this.config.driveId}/root/children`;

      currentPath = currentPath ? `${currentPath}/${segment}` : segment;

      try {
        await this.ensureToken();
        const response = await fetch(parentUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.accessToken!}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            name: segment,
            folder: {},
            '@microsoft.graph.conflictBehavior': 'replace',
          }),
        });

        // 409 Conflict means the folder already exists — that is fine.
        if (!response.ok && response.status !== 409) {
          throw new CloudStorageError(
            'OneDrive',
            'mkdir',
            `HTTP ${response.status}: ${response.statusText}`,
          );
        }
      } catch (err) {
        if (err instanceof CloudStorageError) throw err;
        throw new CloudStorageError(
          'OneDrive',
          'mkdir',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  async exists(filePath: string): Promise<boolean> {
    const result = await this.stat(filePath);
    return result !== null;
  }

  // ── OAuth2 token management ───────────────────────────────────────────────

  private async ensureToken(): Promise<void> {
    // Refresh if the token will expire within 60 seconds.
    if (this.accessToken && Date.now() < this.tokenExpiresAt - 60_000) {
      return;
    }

    try {
      const body = new URLSearchParams({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        refresh_token: this.config.refreshToken,
        grant_type: 'refresh_token',
        scope: 'https://graph.microsoft.com/.default offline_access',
      });

      const response = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });

      if (!response.ok) {
        throw new CloudStorageError(
          'OneDrive',
          'token refresh',
          `HTTP ${response.status}: ${response.statusText}`,
        );
      }

      const data = (await response.json()) as TokenResponse;
      this.accessToken = data.access_token;
      this.tokenExpiresAt = Date.now() + data.expires_in * 1000;

      // If a new refresh token is returned, update our config.
      if (data.refresh_token) {
        this.config = { ...this.config, refreshToken: data.refresh_token };
      }
    } catch (err) {
      if (err instanceof CloudStorageError) throw err;
      throw new CloudStorageError(
        'OneDrive',
        'token refresh',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private async graphGet<T>(url: string): Promise<T> {
    await this.ensureToken();
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${this.accessToken!}` },
    });

    if (!response.ok) {
      throw new CloudStorageError(
        'OneDrive',
        'graphGet',
        `HTTP ${response.status}: ${response.statusText}`,
      );
    }

    return (await response.json()) as T;
  }

  /**
   * Normalize a path for use in Graph API URLs (no leading/trailing slashes,
   * forward slashes only).
   */
  private normalizePath(p: string): string {
    return p.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  }

  /**
   * Build the Graph API URL for a specific item by path.
   */
  private itemUrl(filePath: string): string {
    const normalized = this.normalizePath(filePath);
    return `${GRAPH_BASE}/drives/${this.config.driveId}/root:/${encodeURI(normalized)}`;
  }

  /**
   * Build the Graph API URL to list children of a directory.
   */
  private childrenUrl(dirPath: string): string {
    const normalized = this.normalizePath(dirPath);
    if (!normalized) {
      return `${GRAPH_BASE}/drives/${this.config.driveId}/root/children`;
    }
    return `${GRAPH_BASE}/drives/${this.config.driveId}/root:/${encodeURI(normalized)}:/children`;
  }
}
