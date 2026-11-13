// Review 2026-11-12 #19: before any other import — libuv sizes its pool once.
import './threadpool-size.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from './server.js';
import { SERVICE_HOST, SERVICE_PORT } from './constants.js';

// SEC-H8 / CODE-C1: the redact paths + req serializer live in
// `logger-config.ts` and are applied by `createServer` itself via
// `withRedactDefaults()`. This entry point only needs to pick a level.
const app = await createServer({
  dbPath: ':memory:',
  logger: { level: 'info' },
});
await app.listen({ port: SERVICE_PORT, host: SERVICE_HOST });

if (process.env['NODE_ENV'] === 'development') {
  const userData = path.join(os.homedir(), 'AppData', 'Roaming', '@syncvault', 'app');
  try {
    mkdirSync(userData, { recursive: true });
    const token = app.repos.settings.get('auth_token');
    if (token) {
      writeFileSync(path.join(userData, 'dev-auth-token'), token, { mode: 0o600 });
      // Review 2026-11-12 #174: the CLI no longer reads this file.
      console.warn(
        `Dev auth token written for the app. For the CLI, set SYNCVAULT_TOKEN to the content of ${path.join(userData, 'dev-auth-token')}.`,
      );
    }
  } catch (err) {
    console.warn('Could not write dev auth token sidecar:', err);
  }
}

app.syncEngine.start();
