/**
 * db0 memory extension for the Pi coding agent.
 *
 * Hooks into Pi's extension API to provide:
 * - Memory tools (write, search, list) registered via pi.registerTool()
 * - Automatic fact extraction on turn_end
 * - Context injection via before_agent_start
 * - Memory preservation on session_compact (before compaction discards messages)
 * - Consolidation on session_shutdown
 *
 * Install:
 *   Copy to ~/.pi/agent/extensions/db0/ and restart Pi.
 *
 * The extension auto-detects the Pi ExtensionAPI shape at runtime,
 * so it does not import Pi types directly.
 */

import { db0, defaultEmbeddingFn, PROFILE_CODING_ASSISTANT } from "@db0-ai/core";
import type { Harness, EmbeddingFn, Db0Profile, Db0Backend, ConsolidateFn } from "@db0-ai/core";
import { createSqliteBackend } from "@db0-ai/backends-sqlite";

export interface Db0PiExtensionOptions {
  /** Path to SQLite file. Default: "~/.pi/agent/db0.sqlite" */
  dbPath?: string;
  /** Pre-configured backend. Overrides dbPath. */
  backend?: Db0Backend;
  /** Embedding function. Default: built-in hash embeddings */
  embeddingFn?: EmbeddingFn;
  /** db0 profile. Default: coding-assistant */
  profile?: Db0Profile;
  /** Token budget for context injection. Default: 1500 */
  tokenBudget?: number;
  /** LLM function for memory consolidation. When provided, reconcile() merges semantically similar memories. */
  consolidateFn?: ConsolidateFn;
}

/**
 * Pi ExtensionAPI shape (Pi 0.80.x+).
 * We don't import Pi types to avoid a hard dependency.
 */
interface PiExtensionAPI {
  registerTool(def: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: ((result: { content: { type: string; text: string }[] }) => void) | undefined,
      ctx: Record<string, unknown>,
    ) => Promise<{ content: { type: string; text: string }[] }>;
  }): void;
  on(
    event: string,
    handler: (event: Record<string, unknown>, ctx: Record<string, unknown>) => void | Promise<void>,
  ): void;
}

export async function createDb0PiExtension(
  options: Db0PiExtensionOptions = {},
) {
  const {
    dbPath = `${process.env.HOME ?? "~"}/.pi/agent/db0.sqlite`,
    embeddingFn = defaultEmbeddingFn,
    profile = PROFILE_CODING_ASSISTANT,
    tokenBudget = 1500,
  } = options;

  const backend = options.backend ?? await createSqliteBackend({ dbPath });
  const consolidateFn = options.consolidateFn;

  // Persist immediately so the SQLite file is created on first load.
  // Without this, the file only appears after the first memory write.
  try {
    (backend as any).persist?.();
  } catch {
    // Non-fatal — continue even if persist fails
  }

  let harness = db0.harness({
    agentId: "pi",
    sessionId: `session-${Date.now()}`,
    userId: process.env.USER ?? "default",
    backend,
    embeddingFn,
    profile,
    consolidateFn,
  });

  /**
   * Register the extension with Pi's ExtensionAPI.
   * Called from the extension entry point (index.js).
   */
  function register(pi: PiExtensionAPI): void {
    // ── Memory Tools ──

    pi.registerTool({
      name: "db0_memory_write",
      label: "DB0 Memory Write",
      description:
        "Store a fact in persistent memory. Use 'user' scope for preferences that persist across sessions. Use 'session' scope for temporary context.",
      parameters: {
        type: "object" as const,
        properties: {
          content: { type: "string" as const, description: "The fact to remember" },
          scope: {
            type: "string" as const,
            enum: ["user", "session", "task", "agent"],
            default: "user",
            description: "Memory scope",
          },
          tags: {
            type: "array" as const,
            items: { type: "string" as const },
            description: "Optional tags",
          },
          supersedes: {
            type: "string" as const,
            description: "ID of a memory to supersede",
          },
        },
        required: ["content"],
      },
      execute: async (_toolCallId, params) => {
        const content = params.content as string;
        const scope = (params.scope as string) ?? "user";
        const embedding = await embeddingFn(content);
        const entry = await harness.memory().write({
          content,
          scope: scope as "user" | "session" | "task" | "agent",
          embedding,
          tags: params.tags as string[] | undefined,
          supersedes: params.supersedes as string | undefined,
        });
        return {
          content: [{ type: "text", text: JSON.stringify({ id: entry.id, content, scope, status: "saved" }) }],
        };
      },
    });

    pi.registerTool({
      name: "db0_memory_search",
      label: "DB0 Memory Search",
      description: "Search memories by meaning. Returns the most relevant memories.",
      parameters: {
        type: "object" as const,
        properties: {
          query: { type: "string" as const, description: "What to search for" },
          limit: { type: "number" as const, default: 5, description: "Max results" },
        },
        required: ["query"],
      },
      execute: async (_toolCallId, params) => {
        const query = params.query as string;
        const limit = (params.limit as number) ?? 5;
        const embedding = await embeddingFn(query);
        const results = await harness.memory().search({ embedding, limit });
        return {
          content: [{
            type: "text",
            text: JSON.stringify(
              results.map((r) => ({
                id: r.id,
                content: r.content,
                scope: r.scope,
                score: r.score,
              })),
            ),
          }],
        };
      },
    });

    pi.registerTool({
      name: "db0_memory_list",
      label: "DB0 Memory List",
      description: "List all stored memories.",
      parameters: {
        type: "object" as const,
        properties: {
          scope: {
            type: "string" as const,
            enum: ["user", "session", "task", "agent"],
            description: "Filter by scope",
          },
        },
      },
      execute: async (_toolCallId, params) => {
        const scope = params.scope as "user" | "session" | "task" | "agent" | undefined;
        const memories = await harness.memory().list(scope);
        return {
          content: [{
            type: "text",
            text: JSON.stringify(
              memories.map((m) => ({
                id: m.id,
                content: m.content,
                scope: m.scope,
                status: m.status,
              })),
            ),
          }],
        };
      },
    });

    // ── Lifecycle Hooks ──

    // Inject relevant memories into context before each agent turn
    pi.on("before_agent_start", async (event) => {
      const memories = await harness.memory().list("user");
      if (memories.length === 0) return;

      const ctx = await harness.context().pack("current coding task", { tokenBudget });
      if (ctx.count > 0) {
        await harness.log().append({
          event: "context.injected",
          level: "info",
          data: { count: ctx.count, tokens: ctx.estimatedTokens },
        });

        const systemPrompt = event.systemPrompt as string;
        const memoryText = `\n\n## Memory (from previous sessions)\n${
          (ctx.chunks || []).map((c: any) => `- ${c.content}`).join("\n")
        }\n`;
        return { systemPrompt: systemPrompt + memoryText };
      }
    });

    // Extract facts from assistant responses after each turn
    pi.on("turn_end", async (event) => {
      const content = (event as any).message?.content;
      if (!content || !Array.isArray(content)) return;

      const textBlocks = content
        .filter((b: any) => b?.type === "text" && b.text)
        .map((b: any) => String(b.text));

      if (textBlocks.length === 0) return;

      const extraction = harness.extraction();
      const facts = await extraction.extract(textBlocks.join("\n"));
      for (const fact of facts) {
        await harness.context().ingest(fact.content, {
          scope: fact.scope,
          tags: fact.tags,
        });
      }
    });

    // New session — create fresh harness with same backend
    pi.on("session_start", async () => {
      harness = db0.harness({
        agentId: "pi",
        sessionId: `session-${Date.now()}`,
        userId: process.env.USER ?? "default",
        backend,
        embeddingFn,
        profile,
        consolidateFn,
      });
    });

    // Clean up on shutdown
    pi.on("session_shutdown", async () => {
      try {
        await harness.context().reconcile();
      } catch {
        // Non-fatal
      }
      harness.close();
    });
  }

  return { register, harness, backend };
}
