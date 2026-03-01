// ---------------------------------------------------------------------------
// SyncVault — Ollama Service
// ---------------------------------------------------------------------------
// HTTP client for a locally running Ollama instance (http://127.0.0.1:11434).
// Provides status check, model pull, and chat completion.
// ---------------------------------------------------------------------------

export interface OllamaChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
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
  if (!res.ok) throw new Error(`Ollama /api/tags responded ${res.status}`);
  const json = (await res.json()) as { models?: Array<{ name: string }> };
  return (json.models ?? []).map((m) => m.name);
}

/**
 * Pulls a model from Ollama registry.
 * Streams progress lines and calls `onProgress` with each status message.
 * Resolves when the pull is complete.
 */
export async function pullOllamaModel(
  model: string,
  onProgress?: (status: string) => void,
): Promise<void> {
  const res = await fetch(`${OLLAMA_BASE}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: model, stream: true }),
  });
  if (!res.ok) throw new Error(`Ollama pull failed: ${res.status}`);

  const reader = res.body?.getReader();
  if (!reader) throw new Error('No response body from Ollama pull');

  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const chunk = await (reader as ReadableStreamDefaultReader<Uint8Array>).read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as { status?: string };
        if (obj.status && onProgress) onProgress(obj.status);
      } catch {
        // skip malformed lines
      }
    }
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
  });
  if (!res.ok) throw new Error(`Ollama chat failed: ${res.status}`);
  const json = (await res.json()) as { message?: { content?: string } };
  return json.message?.content ?? '';
}
