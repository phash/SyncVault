// ---------------------------------------------------------------------------
// SyncVault — Peer Routes
// Multi-computer job-config sync via REST peer discovery.
// Peers are other SyncVault instances on the local network.
//
// Routes:
//   GET    /api/peers            List registered peers
//   POST   /api/peers            Register a peer
//   GET    /api/peers/self       Info about this instance
//   GET    /api/peers/self/export  Export all jobs as portable config
//   DELETE /api/peers/:id        Remove a peer
//   GET    /api/peers/:id/jobs   Fetch jobs from a remote peer (proxied)
// ---------------------------------------------------------------------------

import { randomUUID } from 'crypto';
import { hostname } from 'os';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { SERVICE_VERSION } from '../index.js';
import { redactJobListSecrets } from '../redact-job.js';
import { SERVICE_PORT } from '../constants.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Peer {
  id: string;
  name: string;
  host: string;
  port: number;
  relayUrl?: string;
  addedAt: number;
  lastSeen: number | null;
}

// SEC (v0.4.2 audit): validate peer registration with Zod (consistent with
// every other write route) instead of a hand-rolled type-guard. Bounds every
// string so a token-holder can't store multi-MB peer rows, and constrains
// `relayUrl` to a well-formed URL (the old guard accepted any string and
// stored it unchecked — a latent SSRF sink for any future code that dials it).
const RegisterPeerSchema = z.object({
  name: z.string().min(1).max(255),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535).optional(),
  relayUrl: z.string().url().max(2048).optional(),
});

type RegisterPeerBody = z.infer<typeof RegisterPeerSchema>;

interface IdParams {
  id: string;
}

// ---------------------------------------------------------------------------
// In-memory peer store
// ---------------------------------------------------------------------------

const peers = new Map<string, Peer>();

export function clearPeers(): void {
  peers.clear();
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

/**
 * Checks whether a host string is a private/local network address.
 * Prevents SSRF by rejecting public IPs in the peer proxy.
 */
function isPrivateHost(host: string): boolean {
  const h = host.trim().toLowerCase();

  // Localhost variants
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;

  // IPv4 private ranges: 10.x.x.x, 172.16-31.x.x, 192.168.x.x
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number) as [number, number, number, number, number];
    if (a === 10) return true;
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 127) return true;
    return false;
  }

  // IPv6 link-local (fe80::)
  if (h.startsWith('fe80:')) return true;

  // .local mDNS names
  if (h.endsWith('.local')) return true;

  return false;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function peerRoutes(app: FastifyInstance): void {
  // ── GET /api/peers ──────────────────────────────────────────────────────
  app.get('/peers', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ data: Array.from(peers.values()) });
  });

  // ── POST /api/peers ─────────────────────────────────────────────────────
  app.post('/peers', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = RegisterPeerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Validation failed', details: parsed.error.issues });
    }

    const body: RegisterPeerBody = parsed.data;

    if (!isPrivateHost(body.host)) {
      return reply.status(400).send({ error: 'Only private/local network hosts are allowed' });
    }
    const peer: Peer = {
      id: randomUUID(),
      name: body.name.trim(),
      host: body.host.trim(),
      port: body.port ?? SERVICE_PORT,
      ...(body.relayUrl ? { relayUrl: body.relayUrl } : {}),
      addedAt: Date.now(),
      lastSeen: null,
    };

    peers.set(peer.id, peer);
    return reply.status(201).send({ data: peer });
  });

  // ── GET /api/peers/self ─────────────────────────────────────────────────
  // Must be registered before /api/peers/:id to avoid conflict
  app.get('/peers/self', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({
      data: {
        version: SERVICE_VERSION,
        hostname: hostname(),
        uptime: process.uptime(),
        platform: process.platform,
        totalJobs: app.repos.jobs.findAll().length,
      },
    });
  });

  // ── GET /api/peers/self/export ──────────────────────────────────────────
  // Returns all local jobs as a portable export (for peer import).
  // H1 (audit v0.4.2): peer export scrubs source/destination credentials.
  // The transport is plain HTTP on the local network — shipping raw FTP/SFTP
  // passwords across it is the worst-case instance of the H1 finding.
  // A future signed-pairing / encrypted-channel flow (SEC-L09 backlog)
  // could reintroduce credentials as an explicit opt-in; until then, exports
  // describe WHAT to sync, not HOW to authenticate at the remote.
  app.get('/peers/self/export', async (_request: FastifyRequest, reply: FastifyReply) => {
    const jobs = app.repos.jobs.findAll();
    return reply.send({
      data: {
        version: SERVICE_VERSION,
        exportedAt: Date.now(),
        sourceHostname: hostname(),
        jobs: redactJobListSecrets(jobs),
      },
    });
  });

  // ── DELETE /api/peers/:id ───────────────────────────────────────────────
  app.delete<{ Params: IdParams }>(
    '/peers/:id',
    async (request: FastifyRequest<{ Params: IdParams }>, reply: FastifyReply) => {
      const peer = peers.get(request.params.id);
      if (!peer) {
        return reply.status(404).send({ error: 'Peer not found' });
      }

      peers.delete(request.params.id);
      return reply.status(204).send();
    },
  );

  // ── GET /api/peers/:id/jobs ─────────────────────────────────────────────
  // Proxy-fetches the job export from a remote peer instance.
  app.get<{ Params: IdParams }>(
    '/peers/:id/jobs',
    async (request: FastifyRequest<{ Params: IdParams }>, reply: FastifyReply) => {
      const peer = peers.get(request.params.id);
      if (!peer) {
        return reply.status(404).send({ error: 'Peer not found' });
      }

      // Validate host is still private before proxying (defense in depth)
      if (!isPrivateHost(peer.host)) {
        return reply.status(400).send({ error: 'Peer host is not a private network address' });
      }

      const url = `http://${peer.host}:${peer.port}/api/peers/self/export`;

      try {
        // B-7 (audit v0.4.2 re-review): `redirect: 'error'` prevents a
        // compromised peer from 302-redirecting this proxy call to a
        // public URL (SSRF chain). isPrivateHost only validates the
        // ORIGINAL hostname; without this flag, the redirect target
        // would be followed to an unconstrained destination.
        const res = await fetch(url, {
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });

        if (!res.ok) {
          return reply.status(502).send({ error: `Peer returned HTTP ${res.status}` });
        }

        const data = await res.json();

        // Update lastSeen on successful contact
        peer.lastSeen = Date.now();
        peers.set(peer.id, peer);

        return reply.send(data);
      } catch (err: unknown) {
        // A-3 (re-review): avoid forwarding raw error text; peer-host
        // already identifies the target, err message adds no useful
        // information to the client side.
        const code = (err as NodeJS.ErrnoException).code;
        app.log.warn({ err, url }, 'peer proxy fetch failed');
        return reply.status(502).send({
          error: 'Could not reach peer',
          code: code ?? 'PEER_UNREACHABLE',
        });
      }
    },
  );
}
