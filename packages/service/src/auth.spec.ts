// ---------------------------------------------------------------------------
// SyncVault — Auth Plugin Tests
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createAuthTestServer, makeJobPayload } from './test-helpers.js';

describe('Auth Plugin', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createAuthTestServer();
  });

  afterEach(async () => {
    await app.close();
  });

  it('should auto-generate an auth token', () => {
    const token = app.repos.settings.get('auth_token');
    expect(token).toBeDefined();
    expect(typeof token).toBe('string');
    expect(token!.length).toBeGreaterThan(0);
  });

  it('should reject requests without Authorization header', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/jobs',
    });

    expect(res.statusCode).toBe(401);
    const body = res.json<{ error: string }>();
    expect(body.error).toContain('Missing Authorization');
  });

  it('should reject requests with invalid token', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: {
        authorization: 'Bearer invalid-token',
      },
    });

    expect(res.statusCode).toBe(401);
    const body = res.json<{ error: string }>();
    expect(body.error).toContain('Invalid token');
  });

  it('should accept requests with valid token', async () => {
    const token = app.repos.settings.get('auth_token');

    const res = await app.inject({
      method: 'GET',
      url: '/api/jobs',
      headers: {
        authorization: `Bearer ${token}`,
      },
    });

    expect(res.statusCode).toBe(200);
  });

  it('should allow access to /health without auth', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{ status: string }>();
    expect(body.status).toBe('ok');
  });

  it('should allow access to /docs without auth', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/docs/json',
    });

    // Swagger UI routes should be accessible
    expect(res.statusCode).toBe(200);
  });

  it('should allow POST /api/jobs with valid auth', async () => {
    const token = app.repos.settings.get('auth_token');

    const res = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: {
        authorization: `Bearer ${token}`,
      },
      payload: makeJobPayload(),
    });

    expect(res.statusCode).toBe(201);
  });
});
