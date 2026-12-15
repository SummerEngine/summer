// The standalone server uses the running editor's private MCP endpoint on demand.
// Only summerd owns project state and executes editor operations.
import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { EngineSelection } from "../core/engine.js";
import { connectToEditor, editorConnection, editorProjectId, editorProjectPath } from "../core/open-editor.js";

function failure(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, code, message }) }] };
}

export function registerOpenEditorTools(server: McpServer, selection: () => EngineSelection | undefined): void {
  const threadId = randomUUID();
  async function run(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    const target = selection();
    if (target?.instanceId) {
      return failure("editor_target_unavailable", "This session is pinned to a legacy engine instance. Use its engine tools or connect a session to Summer Editor.");
    }
    let client: Client | undefined;
    let dispatched = false;
    try {
      const connection = await editorConnection();
      const path = await editorProjectPath(target);
      if (path) {
        const id = await editorProjectId(connection, path, signal);
        if (!id) return failure("editor_project_unavailable", "Open the requested project in Summer Editor.");
        connection.url.pathname = "/mcp/projects/" + encodeURIComponent(id);
      }
      connection.url.searchParams.set("thread_id", threadId);
      client = await connectToEditor(connection, signal);
      dispatched = true;
      return await client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, {
        timeout: 300000, signal,
      });
    } catch {
      return dispatched
        ? failure("editor_outcome_unknown", "The editor did not return a result. Inspect the project before repeating the operation.")
        : failure("editor_unavailable", "Open Summer Editor and try the editor tool again. Cloud generation is available separately.");
    } finally {
      await client?.close();
    }
  }

  server.tool("editor_help", "Discover operations and arguments in the open Summer Editor. Call with a topic for details.",
    { topic: z.string().optional() }, { readOnlyHint: true },
    (args, extra) => run("editor_help", args, extra.signal));
  server.tool("editor_exec", "Run an operation or batch in the open Summer Editor. Use editor_help for the project's operations.",
    {
      op: z.string().optional(),
      args: z.record(z.unknown()).optional(),
      calls: z.array(z.object({ op: z.string(), args: z.record(z.unknown()).optional(), return_output: z.boolean().optional() })).optional(),
      max_chars: z.number().int().min(500).max(32000).optional(),
    },
    (args, extra) => run("editor_exec", args, extra.signal));
}
