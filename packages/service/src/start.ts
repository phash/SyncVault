import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from './server.js';

const app = await createServer({ logger: true, dbPath: ':memory:' });
await app.listen({ port: 7432, host: '127.0.0.1' });

if (process.env['NODE_ENV'] === 'development') {
  const userData = path.join(os.homedir(), 'AppData', 'Roaming', '@syncvault', 'app');
  try {
    mkdirSync(userData, { recursive: true });
    const token = app.repos.settings.get('auth_token');
    if (token) {
      writeFileSync(path.join(userData, 'dev-auth-token'), token, { mode: 0o600 });
    }
  } catch (err) {
    console.warn('Could not write dev auth token sidecar:', err);
  }
}

app.syncEngine.start();
