// The standalone server uses the running editor's private MCP endpoint on demand.
// Only summerd owns project state and executes editor operations.
import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, toNamespacedPath } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { findProjectRoot, type EngineSelection } from "../core/engine.js";
import { TOOLKIT_VERSION } from "../core/version.js";

function daemonDirectory(): string {
  if (process.env.SUMMERD_DIR) {
    if (!isAbsolute(process.env.SUMMERD_DIR)) throw new Error("SUMMERD_DIR must be an absolute directory.");
    return process.env.SUMMERD_DIR;
  }
  const home = homedir();
  let base = process.env.XDG_DATA_HOME || join(home, ".local", "share");
  if (process.platform === "darwin") base = join(home, "Library", "Application Support");
  if (process.platform === "win32") base = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  return join(base, "Summer", "editor");
}

async function editorConnection() {
  const descriptor = join(daemonDirectory(), "tmp", "mcp-http-bridge.json");
  const { base_url, token } = JSON.parse(await readFile(descriptor, "utf8"));
  const url = new URL(base_url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/mcp"
      || url.username || url.password || url.search || url.hash || typeof token !== "string" || !token) {
    throw new Error("Invalid local Summer Editor connection.");
  }
  return { url, token };
}

type Connection = Awaited<ReturnType<typeof editorConnection>>;

async function connect({ url, token }: Connection, signal: AbortSignal) {
  const client = new Client({ name: "summer-engine-standalone", version: TOOLKIT_VERSION });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: "Bearer " + token } },
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  });
  try {
    await client.connect(transport, { timeout: 3000, signal });
    if (client.getServerVersion()?.name !== "summer-editor") throw new Error("Unexpected local MCP server.");
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

function failure(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ ok: false, code, message }) }] };
}

const projectList = z.object({
  projects: z.array(z.object({ project_id: z.string(), project_path: z.string() })),
});

// Resolve paths through the editor's catalog. Project IDs are owned by the editor.
// A pinned path must never silently fall back to a different active project.
async function projectId(connection: Connection, path: string, signal: AbortSignal): Promise<string | undefined> {
  const client = await connect(connection, signal);
  try {
    const result = await client.request({
      method: "tools/call", params: { name: "editor_exec", arguments: { op: "project.list", max_chars: 32000 } },
    }, CallToolResultSchema, { signal });
    const first = result.content[0];
    if (result.isError || first?.type !== "text") return;
    const { projects } = projectList.parse(JSON.parse(first.text));
    const canonical = await realpath(resolve(path)).catch(() => undefined);
    if (!canonical) return;
    for (const project of projects) {
      const listed = await realpath(project.project_path).catch(() => undefined);
      if (listed && toNamespacedPath(listed) === toNamespacedPath(canonical)) return project.project_id;
    }
  } finally {
    await client.close();
  }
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
      const path = target?.projectPath || (target?.cwd && await findProjectRoot(target.cwd));
      if (path) {
        const id = await projectId(connection, path, signal);
        if (!id) return failure("editor_project_unavailable", "Open the requested project in Summer Editor.");
        connection.url.pathname = "/mcp/projects/" + encodeURIComponent(id);
      }
      connection.url.searchParams.set("thread_id", threadId);
      client = await connect(connection, signal);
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
