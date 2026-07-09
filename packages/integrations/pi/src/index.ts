/**
 * db0 Memory Extension — Pi extension entry point.
 *
 * Exports a default function that Pi loads as the extension.
 * Also re-exports createDb0PiExtension for programmatic use.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createDb0PiExtension } from "./extension";
import { db0, defaultEmbeddingFn, PROFILE_CODING_ASSISTANT } from "@db0-ai/core";
import { homedir } from "node:os";
import { join } from "node:path";

const DB_PATH = join(homedir(), ".pi", "agent", "db0.sqlite");
const TOKEN_BUDGET = 1500;

const SCOPE_ENUM = ["user", "session", "task", "agent"] as const;

export default async function (pi: ExtensionAPI) {
  // Create backend + initial harness (harness replaced on session_start)
  const { backend } = await createDb0PiExtension({ dbPath: DB_PATH });

  // Persist immediately so the SQLite file is created on first load
  try {
    (backend as any).persist?.();
  } catch { /* non-fatal */ }

  let harness = db0.harness({
    agentId: "pi",
    sessionId: `session-${Date.now()}`,
    userId: process.env.USER ?? "default",
    backend,
    embeddingFn: defaultEmbeddingFn,
    profile: PROFILE_CODING_ASSISTANT,
  });

  // ── Memory Tools ──

  pi.registerTool({
    name: "db0_memory_write",
    label: "DB0 Memory Write",
    description: "Store a fact in persistent memory. Use 'user' scope for preferences that persist across sessions. Use 'session' scope for temporary context.",
    parameters: Type.Object({
      content: Type.String({ description: "The fact to remember" }),
      scope: Type.Optional(
        Type.String({ enum: SCOPE_ENUM, default: "user", description: "Memory scope" })
      ),
      tags: Type.Optional(
        Type.Array(Type.String(), { description: "Optional tags" })
      ),
      supersedes: Type.Optional(
        Type.String({ description: "ID of a memory to supersede" })
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const content = params.content as string;
      const scope = (params.scope as string) ?? "user";
      const embedding = await defaultEmbeddingFn(content);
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
    parameters: Type.Object({
      query: Type.String({ description: "What to search for" }),
      limit: Type.Optional(Type.Number({ default: 5, description: "Max results" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const query = params.query as string;
      const limit = (params.limit as number) ?? 5;
      const embedding = await defaultEmbeddingFn(query);
      const results = await harness.memory().search({ embedding, limit });
      return {
        content: [{
          type: "text",
          text: JSON.stringify(results.map((r: any) => ({
            id: r.id,
            content: r.content,
            scope: r.scope,
            score: r.score,
          }))),
        }],
      };
    },
  });

  pi.registerTool({
    name: "db0_memory_list",
    label: "DB0 Memory List",
    description: "List all stored memories.",
    parameters: Type.Object({
      scope: Type.Optional(
        Type.String({ enum: SCOPE_ENUM, description: "Filter by scope" })
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const memories = await harness.memory().list(params.scope as "user" | "session" | "task" | "agent" | undefined);
      return {
        content: [{
          type: "text",
          text: JSON.stringify(memories.map((m: any) => ({
            id: m.id,
            content: m.content,
            scope: m.scope,
            status: m.status,
          }))),
        }],
      };
    },
  });

  // ── Lifecycle Hooks ──

  pi.on("before_agent_start", async (event) => {
    try {
      const ctx = await harness.context().pack("current coding task", { tokenBudget: TOKEN_BUDGET });
      if (ctx.count > 0) {
        const memoryText = `\n\n## Memory (from previous sessions)\n${
          (ctx.chunks || []).map((c: any) => `- ${c.content}`).join("\n")
        }\n`;
        return { systemPrompt: event.systemPrompt + memoryText };
      }
    } catch {
      // Non-fatal — continue without memory injection
    }
  });

  pi.on("turn_end", async (event) => {
    try {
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
    } catch {
      // Non-fatal — continue without extraction
    }
  });

  pi.on("session_start", async () => {
    harness = db0.harness({
      agentId: "pi",
      sessionId: `session-${Date.now()}`,
      userId: process.env.USER ?? "default",
      backend,
      embeddingFn: defaultEmbeddingFn,
      profile: PROFILE_CODING_ASSISTANT,
    });
  });

  pi.on("session_shutdown", async () => {
    try {
      await harness.context().reconcile();
    } catch {
      // Non-fatal
    }
    harness.close();
  });
}

export { createDb0PiExtension };
export type { Db0PiExtensionOptions } from "./extension";
