// ---------------------------------------------------------------------------
// SyncVault — LLM Service
// ---------------------------------------------------------------------------
// Abstraction over node-llama-cpp for local GGUF model inference.
// The service is loaded lazily; no model is required at startup.
//
// Usage:
//   const svc = new LlamaCppLlmService();
//   await svc.loadModel('/path/to/model.gguf');
//   const reply = await svc.chat([{ role: 'user', content: 'Hello' }]);
// ---------------------------------------------------------------------------

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface LlmService {
  /** Whether a model is currently loaded and ready. */
  isReady(): boolean;
  /** Path to the currently loaded model, or null. */
  getModelPath(): string | null;
  /** Load (or reload) a GGUF model from the given path. */
  loadModel(modelPath: string): Promise<void>;
  /** Unload the current model and free memory. */
  unload(): Promise<void>;
  /** Run a chat completion. Throws if not ready. */
  chat(messages: ChatMessage[]): Promise<string>;
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

const SYSTEM_PROMPT = `You are the SyncVault AI Job Creator, a helpful assistant embedded in a Windows backup & sync application.
Your sole purpose is to help the user create and configure backup jobs through conversation.

When the user describes what they want to back up, respond with a concise JSON block (wrapped in triple backticks and "json") containing the job configuration, followed by a short human-readable confirmation.

Job configuration JSON schema:
{
  "name": "string",
  "description": "string",
  "type": "backup" | "sync",
  "source": { "type": "local" | "ftp" | "sftp" | "s3", "path": "string", ...credentials if needed },
  "destination": { "type": "local" | "ftp" | "sftp" | "s3", "path": "string", ...credentials if needed },
  "triggers": [{ "type": "manual" | "schedule" | "watcher", ...schedule if needed }],
  "options": { "conflictStrategy": "newer-wins" | "overwrite" | "skip", "deleteOrphans": false }
}

Ask clarifying questions if the user's request is ambiguous. Always be brief and friendly.`;

// ---------------------------------------------------------------------------
// LlamaCpp implementation (lazy load to avoid startup cost)
// ---------------------------------------------------------------------------

/** The part of node-llama-cpp this service calls. */
interface LlamaModule {
  getLlama: () => Promise<unknown>;
  LlamaChatSession: new (opts: { contextSequence: unknown; systemPrompt?: string }) => {
    prompt: (msg: string) => Promise<string>;
  };
}

// Review 2026-11-12 #205: node-llama-cpp is not a dependency of the service
// (it is never packaged, and its transitive tree — ipull, cmake-js, native
// @reflink addons — shipped as dead weight). A developer who wants the local
// GGUF backend installs it by hand. A specifier in a variable keeps tsc from
// requiring the package's types.
const LLAMA_MODULE: string = 'node-llama-cpp';

async function importLlama(): Promise<LlamaModule> {
  try {
    // Cast: a dynamic import by variable is untyped (see LLAMA_MODULE).
    return (await import(LLAMA_MODULE)) as LlamaModule;
  } catch {
    throw new Error(
      'Local LLM backend is not installed. Please select Anthropic or a custom provider.',
    );
  }
}

/**
 * Concrete LLM service backed by node-llama-cpp (local GGUF models).
 * Requires the user to have configured a GGUF model file path.
 */
export class LlamaCppLlmService implements LlmService {
  private modelPath: string | null = null;

  // These are typed as unknown because node-llama-cpp is a peer dep and
  // may not be installed in all environments (e.g. test).
  private llamaInstance: unknown = null;
  private loadedModel: unknown = null;
  private context: unknown = null;

  isReady(): boolean {
    return this.loadedModel !== null && this.context !== null;
  }

  getModelPath(): string | null {
    return this.modelPath;
  }

  async loadModel(modelPath: string): Promise<void> {
    await this.unload();

    const { getLlama } = await importLlama();
    this.llamaInstance = await getLlama();

    const llama = this.llamaInstance as {
      loadModel: (opts: { modelPath: string }) => Promise<unknown>;
    };
    this.loadedModel = await llama.loadModel({ modelPath });

    const model = this.loadedModel as {
      createContext: () => Promise<unknown>;
    };
    this.context = await model.createContext();
    this.modelPath = modelPath;
  }

  async unload(): Promise<void> {
    if (this.context) {
      const ctx = this.context as { dispose?: () => Promise<void> };
      await ctx.dispose?.();
      this.context = null;
    }
    if (this.loadedModel) {
      const mdl = this.loadedModel as { dispose?: () => Promise<void> };
      await mdl.dispose?.();
      this.loadedModel = null;
    }
    this.modelPath = null;
  }

  async chat(messages: ChatMessage[]): Promise<string> {
    if (!this.isReady()) {
      throw new Error('LLM model not loaded. Configure a GGUF model path in Settings → AI Bot.');
    }

    const { LlamaChatSession } = await importLlama();

    const ctx = this.context as { getSequence: () => unknown };
    const session = new LlamaChatSession({
      contextSequence: ctx.getSequence(),
      systemPrompt: SYSTEM_PROMPT,
    });

    // Replay prior messages as context, then prompt with the last user message
    const userMessages = messages.filter((m) => m.role === 'user');
    const lastUser = userMessages[userMessages.length - 1];
    if (!lastUser) throw new Error('No user message provided');

    // For simplicity: inject prior turns as context prefix, then prompt
    const contextPrefix = messages
      .slice(0, -1)
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
      .join('\n');

    const prompt = contextPrefix
      ? `Previous conversation:\n${contextPrefix}\n\nUser: ${lastUser.content}`
      : lastUser.content;

    return session.prompt(prompt);
  }
}
