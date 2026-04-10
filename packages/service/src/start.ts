import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { FastifyRequest } from 'fastify';
import { createServer } from './server.js';

const app = await createServer({
  dbPath: ':memory:',
  logger: {
    level: 'info',
    serializers: {
      req(request: FastifyRequest): Record<string, unknown> {
        // Strip ?token=... from URL before logging (SEC-1 defense-in-depth)
        const url = request.url;
        const scrubbed = url.replace(/([?&])token=[^&]*/g, '$1token=[REDACTED]');
        return {
          method: request.method,
          url: scrubbed,
          hostname: request.hostname,
          remoteAddress: request.ip,
          remotePort: request.socket.remotePort,
        };
      },
    },
  },
});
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
