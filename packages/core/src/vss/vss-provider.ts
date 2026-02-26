// ---------------------------------------------------------------------------
// SyncVault — Volume Shadow Copy (VSS) Provider
// ---------------------------------------------------------------------------

import { execFile } from 'node:child_process';
import { VSSError } from '../models/errors.js';

// ── Types ───────────────────────────────────────────────────────────────────

export interface ShadowCopyInfo {
  /** The UNC-style shadow copy volume path (e.g. \\?\GLOBALROOT\Device\HarddiskVolumeShadowCopy42) */
  shadowPath: string;
  /** The GUID-based shadow copy ID (e.g. {abcd1234-...}) */
  shadowId: string;
}

// ── VSSProvider ─────────────────────────────────────────────────────────────

/**
 * Provides Volume Shadow Copy (VSS) operations on Windows.
 *
 * Uses `vssadmin` to create/delete shadow copies so that open or locked files
 * can be backed up consistently.  Falls back gracefully when VSS is
 * unavailable (non-Windows systems or insufficient privileges).
 */
export class VSSProvider {
  /**
   * Create a VSS shadow copy for the given drive.
   *
   * @param drive - Drive letter with colon, e.g. `"C:"` or `"D:"`
   * @returns Shadow copy info including the shadow volume path and ID.
   * @throws {VSSError} If the shadow copy cannot be created or the output
   *   cannot be parsed.
   */
  async createShadowCopy(drive: string): Promise<ShadowCopyInfo> {
    const stdout = await this.runVssAdmin([
      'create',
      'shadow',
      `/for=${drive}`,
    ]);

    const idMatch = stdout.match(/Shadow Copy ID:\s*(\{[^}]+\})/i);
    const pathMatch = stdout.match(
      /Shadow Copy Volume Name:\s*(\\\\[^\r\n]+)/i,
    );

    if (!idMatch?.[1] || !pathMatch?.[1]) {
      throw new VSSError(
        'parse',
        'Could not parse shadow copy info from vssadmin output',
      );
    }

    return {
      shadowId: idMatch[1],
      shadowPath: pathMatch[1],
    };
  }

  /**
   * Delete a previously created shadow copy.
   *
   * @param shadowId - The shadow copy GUID (e.g. `"{abcd1234-...}"`)
   * @throws {VSSError} If the deletion fails.
   */
  async deleteShadowCopy(shadowId: string): Promise<void> {
    await this.runVssAdmin([
      'delete',
      'shadows',
      `/shadow=${shadowId}`,
      '/quiet',
    ]);
  }

  /**
   * Run a callback with a temporary shadow copy.
   *
   * Creates a shadow copy for `drive`, passes the shadow volume path to
   * `callback`, and ensures the shadow copy is deleted afterwards — even if
   * the callback throws.
   *
   * @param drive    - Drive letter with colon (e.g. `"C:"`)
   * @param callback - Async function that receives the shadow copy path
   * @returns The value returned by `callback`.
   */
  async withShadowCopy<T>(
    drive: string,
    callback: (shadowPath: string) => Promise<T>,
  ): Promise<T> {
    const { shadowPath, shadowId } = await this.createShadowCopy(drive);
    try {
      return await callback(shadowPath);
    } finally {
      await this.deleteShadowCopy(shadowId);
    }
  }

  /**
   * Check whether VSS is available on this system.
   *
   * Attempts to run `vssadmin list shadows`.  Returns `true` if the command
   * succeeds, `false` otherwise (e.g. on non-Windows or without admin rights).
   */
  async isAvailable(): Promise<boolean> {
    try {
      await this.runVssAdmin(['list', 'shadows']);
      return true;
    } catch {
      return false;
    }
  }

  // ── Private helpers ─────────────────────────────────────────────────────

  private runVssAdmin(args: string[]): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      execFile(
        'vssadmin',
        args,
        (error: Error | null, stdout: string, _stderr: string) => {
          if (error) {
            const operation = args[0] ?? 'unknown';
            reject(new VSSError(operation, error.message));
          } else {
            resolve(stdout);
          }
        },
      );
    });
  }
}
