// ---------------------------------------------------------------------------
// SyncVault — Workflow Routes
// ---------------------------------------------------------------------------
// REST API for the DAG-based Workflow model (parallel to Job routes).
// ---------------------------------------------------------------------------

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { TriggerSchema } from '@syncvault/core';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const WorkflowStepSchema = z.object({
  id: z.string(),
  type: z.enum([
    'source',
    'copy',
    'move',
    'delete',
    'delete-condition',
    'pack',
    'compare',
    'filter',
    'wait',
    'email',
    'destination',
  ]),
  config: z.record(z.string(), z.unknown()).default({}),
  retryCount: z.number().int().min(0).max(10).default(0),
  retryDelayMs: z.number().int().min(0).default(5000),
});

const WorkflowEdgeSchema = z.object({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  condition: z.enum(['always', 'on-success', 'on-failure']).default('always'),
  trigger: z
    .object({
      type: z.string(),
      cron: z.string().optional(),
      debounceMs: z.number().int().min(0).optional(),
    })
    .optional(),
});

const CreateWorkflowBodySchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  steps: z.array(WorkflowStepSchema).min(1),
  edges: z.array(WorkflowEdgeSchema).default([]),
  triggers: z.array(TriggerSchema).default([]),
  enabled: z.boolean().default(true),
});

const UpdateWorkflowBodySchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  steps: z.array(WorkflowStepSchema).optional(),
  edges: z.array(WorkflowEdgeSchema).optional(),
  triggers: z.array(TriggerSchema).optional(),
  enabled: z.boolean().optional(),
});

interface IdParams {
  id: string;
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export default function workflowRoutes(app: FastifyInstance): void {
  // ── GET /workflows ──────────────────────────────────────────────────────
  app.get('/workflows', async (_req: FastifyRequest, reply: FastifyReply) => {
    const workflows = app.repos.workflows.findAll();
    return reply.send({ data: workflows });
  });

  // ── POST /workflows ─────────────────────────────────────────────────────
  app.post('/workflows', async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = CreateWorkflowBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: 'Invalid workflow data', details: parsed.error.issues });
    }
    const workflow = app.repos.workflows.create(parsed.data);
    app.syncEngine.addWorkflowToScheduler(workflow);
    return reply.status(201).send({ data: workflow });
  });

  // ── GET /workflows/:id ──────────────────────────────────────────────────
  app.get('/workflows/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as IdParams;
    const workflow = app.repos.workflows.findById(id);
    if (!workflow) {
      return reply.status(404).send({ error: 'Workflow not found' });
    }
    return reply.send({ data: workflow });
  });

  // ── PATCH /workflows/:id ────────────────────────────────────────────────
  app.patch('/workflows/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as IdParams;

    const existing = app.repos.workflows.findById(id);
    if (!existing) {
      return reply.status(404).send({ error: 'Workflow not found' });
    }

    const parsed = UpdateWorkflowBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: 'Invalid workflow data', details: parsed.error.issues });
    }

    const updated = app.repos.workflows.update(id, parsed.data);
    // Re-register cron triggers with updated config
    app.syncEngine.removeWorkflowFromScheduler(id);
    app.syncEngine.addWorkflowToScheduler(updated);
    return reply.send({ data: updated });
  });

  // ── DELETE /workflows/:id ───────────────────────────────────────────────
  app.delete('/workflows/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as IdParams;
    const deleted = app.repos.workflows.delete(id);
    if (!deleted) {
      return reply.status(404).send({ error: 'Workflow not found' });
    }
    app.syncEngine.removeWorkflowFromScheduler(id);
    return reply.status(204).send();
  });

  // ── POST /workflows/:id/run ─────────────────────────────────────────────
  app.post('/workflows/:id/run', async (request: FastifyRequest, reply: FastifyReply) => {
    const { id } = request.params as IdParams;
    const workflow = app.repos.workflows.findById(id);
    if (!workflow) {
      return reply.status(404).send({ error: 'Workflow not found' });
    }

    try {
      // Delegate to the SyncEngine which creates a DB run entry and manages execution
      const runId = await app.syncEngine.runWorkflow(id);
      return reply.status(202).send({ data: { runId } });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.status(500).send({ error: message });
    }
  });
}
