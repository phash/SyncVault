#!/usr/bin/env node
// SyncVault — Code Signing Setup Helper
// Calls create-test-cert.ps1 on Windows, shows instructions on other platforms.

import { execSync } from 'child_process';
import { existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');

console.log('SyncVault — Code Signing Setup\n');

if (process.platform !== 'win32') {
  console.log('Code signing setup requires Windows.');
  console.log('On Windows, run: npm run setup-signing -w packages/app');
  console.log('\nFor CI/CD, set these environment variables:');
  console.log('  CSC_LINK          — Base64-encoded .pfx certificate');
  console.log('  CSC_KEY_PASSWORD  — Certificate password');
  process.exit(0);
}

// Ensure build directory exists
const buildDir = join(rootDir, 'build');
if (!existsSync(buildDir)) {
  mkdirSync(buildDir, { recursive: true });
}

const ps1Script = join(__dirname, 'create-test-cert.ps1');

try {
  console.log('Running PowerShell certificate creation script...\n');
  execSync(
    `powershell -ExecutionPolicy Bypass -File "${ps1Script}"`,
    { stdio: 'inherit', cwd: rootDir }
  );
  console.log('\nSetup complete!');
  console.log('Load the signing env vars with:');
  console.log('  set -a && source .env.signing.local && set +a');
  console.log('Or on Windows CMD:');
  console.log('  for /f "tokens=1,2 delims==" %a in (.env.signing.local) do set %a=%b');
} catch (err) {
  console.error('\nFailed to create certificate:', err.message);
  console.error('Try running PowerShell as Administrator and re-run.');
  process.exit(1);
}
