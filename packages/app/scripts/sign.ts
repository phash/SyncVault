/**
 * SyncVault — Code Signing Script (Placeholder)
 *
 * This script documents the code signing process for SyncVault Windows builds.
 * It is intended to be used as a custom signing hook with electron-builder.
 *
 * ## Prerequisites
 *
 * 1. Obtain a Windows Authenticode Code Signing Certificate:
 *    - Standard certificates work but may trigger SmartScreen warnings initially.
 *    - EV (Extended Validation) certificates provide immediate SmartScreen trust.
 *    - Recommended CAs: DigiCert, Sectigo, GlobalSign.
 *
 * 2. Install signing tools:
 *    - Windows SDK (signtool.exe) — included with Visual Studio or standalone SDK.
 *    - Or use AzureSignTool for cloud-based EV signing with Azure Key Vault.
 *
 * 3. Set environment variables:
 *    - CSC_LINK            — Path to .pfx/.p12 certificate file (standard cert).
 *    - CSC_KEY_PASSWORD    — Password for the certificate private key.
 *    - For EV certs with Azure Key Vault:
 *      - AZURE_KEY_VAULT_URI
 *      - AZURE_KEY_VAULT_CLIENT_ID
 *      - AZURE_KEY_VAULT_CLIENT_SECRET
 *      - AZURE_KEY_VAULT_CERTIFICATE
 *      - AZURE_KEY_VAULT_TENANT_ID
 *
 * ## Usage
 *
 * This script is referenced in electron-builder.yml under `win.sign`.
 * When enabled, electron-builder will call this script for each file
 * that needs to be signed (EXE, DLL, MSI, etc.).
 *
 * To enable:
 * 1. Uncomment the `sign` field in electron-builder.yml under `win`.
 * 2. Implement the signing logic below.
 * 3. Set the required environment variables in your CI/CD pipeline.
 *
 * ## Signing Process
 *
 * The signing process uses the following steps:
 * 1. Validate that the certificate and password environment variables are set.
 * 2. Invoke signtool.exe (or AzureSignTool) with:
 *    - SHA-256 hash algorithm
 *    - RFC 3161 timestamp server (e.g., http://timestamp.digicert.com)
 *    - The target file path provided by electron-builder
 * 3. Verify the signature after signing.
 *
 * ## Timestamp Servers
 *
 * Always use a timestamp server to ensure signatures remain valid after
 * the certificate expires:
 *   - http://timestamp.digicert.com
 *   - http://timestamp.sectigo.com
 *   - http://timestamp.globalsign.com/tsa/r6advanced1
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';

interface SignOptions {
  path: string;
  hash?: string;
  isNest?: boolean;
}

/**
 * Custom signing function for electron-builder.
 *
 * electron-builder calls this function with a configuration object
 * containing the path to the file that needs signing.
 *
 * @param configuration - The signing configuration from electron-builder
 */
export default async function sign(configuration: SignOptions): Promise<void> {
  const filePath = configuration.path;

  // Validate environment
  const certPath = process.env['CSC_LINK'];
  const certPassword = process.env['CSC_KEY_PASSWORD'];

  if (!certPath || !certPassword) {
    console.warn(
      '[sign] CSC_LINK or CSC_KEY_PASSWORD not set — skipping code signing for:',
      path.basename(filePath),
    );
    return;
  }

  const timestampServer = 'http://timestamp.digicert.com';
  const hashAlgorithm = configuration.hash ?? 'sha256';

  // Build signtool arguments (using execFileSync to avoid shell injection)
  const signArgs = [
    'sign',
    '/fd',
    hashAlgorithm,
    '/f',
    certPath,
    '/p',
    certPassword,
    '/tr',
    timestampServer,
    '/td',
    hashAlgorithm,
    filePath,
  ];

  console.log(`[sign] Signing: ${path.basename(filePath)}`);

  try {
    execFileSync('signtool.exe', signArgs, { stdio: 'pipe' });
    console.log(`[sign] Successfully signed: ${path.basename(filePath)}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`[sign] Failed to sign ${path.basename(filePath)}: ${message}`);
  }

  // Verify signature
  try {
    execFileSync('signtool.exe', ['verify', '/pa', filePath], { stdio: 'pipe' });
    console.log(`[sign] Signature verified: ${path.basename(filePath)}`);
  } catch {
    console.warn(`[sign] Signature verification failed for: ${path.basename(filePath)}`);
  }
}
