// ---------------------------------------------------------------------------
// SyncVault — Ollama Service
// ---------------------------------------------------------------------------
// HTTP client for a locally running Ollama instance (http://127.0.0.1:11434).
// Provides status check, model pull (with progress + cancellation), and chat.
// ---------------------------------------------------------------------------

import { assertFetchOk } from './fetch-guard.js';
import { OllamaModelMissingError } from '../service-errors.js';

export interface OllamaChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface OllamaPullProgress {
  status: string;
  completed?: number;
  total?: number;
  /** 0–100 percentage; undefined when total is not yet known. */
  percent?: number;
}

const OLLAMA_BASE = 'http://127.0.0.1:11434';

/** Returns true when Ollama is reachable and its /api/tags endpoint responds. */
export async function isOllamaRunning(): Promise<boolean> {
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/tags`, { signal: AbortSignal.timeout(3000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Lists model names available in the local Ollama installation. */
export async function listOllamaModels(): Promise<string[]> {
  const res = await fetch(`${OLLAMA_BASE}/api/tags`, { signal: AbortSignal.timeout(5000) });
  await assertFetchOk(res, { buildMessage: (status) => `Ollama /api/tags responded ${status}` });
  const json = (await res.json()) as { models?: Array<{ name: string }> };
  return (json.models ?? []).map((m) => m.name);
}

/**
 * Review 2026-11-12 #177: whether `model` is among the installed `models`.
 * Ollama names an untagged model `<name>:latest`, so `llama3` and
 * `llama3:latest` are the same model.
 */
export function isModelInstalled(model: string, models: readonly string[]): boolean {
  // The tag lives in the last path segment: a registry host with a port
  // (`localhost:5000/team/model`) carries a ':' that is not a tag.
  const withTag = (name: string): string =>
    name.slice(name.lastIndexOf('/') + 1).includes(':') ? name : `${name}:latest`;
  const wanted = withTag(model.trim());
  return models.some((m) => withTag(m.trim()) === wanted);
}

/**
 * Pulls a model from Ollama registry.
 * Streams NDJSON progress lines; calls `onProgress` with each event.
 * Pass an `AbortSignal` to cancel mid-download.
 */
export async function pullOllamaModel(
  model: string,
  onProgress?: (evt: OllamaPullProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(`${OLLAMA_BASE}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: model, stream: true }),
    signal,
  });
  await assertFetchOk(res, { buildMessage: (status) => `Ollama pull failed: ${status}` });

  const reader = res.body?.getReader();
  if (!reader) throw new Error('No response body from Ollama pull');

  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const chunk = await (reader as ReadableStreamDefaultReader<Uint8Array>).read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as {
            status?: string;
            completed?: number;
            total?: number;
          };
          if (obj.status && onProgress) {
            const percent =
              obj.total && obj.total > 0
                ? Math.round(((obj.completed ?? 0) / obj.total) * 100)
                : undefined;
            onProgress({ status: obj.status, completed: obj.completed, total: obj.total, percent });
          }
        } catch {
          // skip malformed lines
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Sends messages to Ollama chat endpoint and returns the assistant reply.
 */
export async function ollamaChat(model: string, messages: OllamaChatMessage[]): Promise<string> {
  const res = await fetch(`${OLLAMA_BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: false }),
    signal: AbortSignal.timeout(120_000),
  });
  // #177: Ollama answers 404 for a model that is not installed.
  if (res.status === 404) throw new OllamaModelMissingError(model);
  await assertFetchOk(res, { buildMessage: (status) => `Ollama chat failed: ${status}` });
  const json = (await res.json()) as { message?: { content?: string } };
  return json.message?.content ?? '';
}
