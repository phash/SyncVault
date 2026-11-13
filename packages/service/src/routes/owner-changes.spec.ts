// ---------------------------------------------------------------------------
// SyncVault — job / Sicherung changes reach the app (review 2026-11-12 #165)
// ---------------------------------------------------------------------------
// The tray stayed red ("Letzter Lauf mit Problemen") after the failed job
// was deleted or switched off: the service sent no event, so the app kept
// the owner as failed until the WebSocket reconnected.
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestServer, makeJobPayload } from '../test-helpers.js';

type OwnerChange = { ownerId: string; kind: string; change: string; enabled?: boolean };

describe('owners:changed', () => {
  let app: FastifyInstance;
  let seen: OwnerChange[];

  beforeEach(async () => {
    app = await createTestServer();
    seen = [];
    app.syncEngine.on('owners:changed', (e: OwnerChange) => seen.push(e));
  });

  afterEach(async () => {
    await app.close();
  });

  it('is sent when a job is switched off and when it is deleted', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: makeJobPayload(),
    });
    const id = created.json<{ data: { id: string } }>().data.id;

    const off = await app.inject({
      method: 'PUT',
      url: `/api/jobs/${id}`,
      payload: { enabled: false },
    });
    expect(off.statusCode).toBe(200);
    expect(seen).toEqual([{ ownerId: id, kind: 'job', change: 'updated', enabled: false }]);

    const del = await app.inject({ method: 'DELETE', url: `/api/jobs/${id}` });
    expect(del.statusCode).toBe(204);
    expect(seen.at(-1)).toEqual({ ownerId: id, kind: 'job', change: 'deleted' });
  });

  it('is sent when a Sicherung is switched off and when it is deleted', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: {
        name: 'Sicherung',
        description: '',
        steps: [
          {
            id: 'source-1',
            type: 'source',
            config: { path: '/tmp/sv-owner-src' },
            retryCount: 0,
            retryDelayMs: 0,
          },
          {
            id: 'dest-1',
            type: 'destination',
            config: { path: '/tmp/sv-owner-dest' },
            retryCount: 0,
            retryDelayMs: 0,
          },
        ],
        edges: [{ id: 'e1', from: 'source-1', to: 'dest-1', condition: 'always' }],
        triggers: [{ type: 'manual' }],
        enabled: true,
      },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ data: { id: string } }>().data.id;

    const off = await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${id}`,
      payload: { enabled: false },
    });
    expect(off.statusCode).toBe(200);
    expect(seen).toEqual([{ ownerId: id, kind: 'workflow', change: 'updated', enabled: false }]);

    const del = await app.inject({ method: 'DELETE', url: `/api/workflows/${id}` });
    expect(del.statusCode).toBe(204);
    expect(seen.at(-1)).toEqual({ ownerId: id, kind: 'workflow', change: 'deleted' });
  });
});
