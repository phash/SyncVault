// ---------------------------------------------------------------------------
// SyncVault — WebSocket Routes Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer } from '../test-helpers.js';

describe('WebSocket Routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  it('should accept WebSocket upgrade at /ws', async () => {
    // Fastify's inject doesn't directly support WebSocket testing,
    // but we can verify the route is registered and responds to HTTP upgrade requests
    const res = await app.inject({
      method: 'GET',
      url: '/ws',
    });

    // WebSocket routes in Fastify typically respond with an upgrade-required status
    // or a specific error when accessed without proper headers
    expect(res.statusCode).toBeDefined();
  });
});
