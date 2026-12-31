import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, toNamespacedPath } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { engineBinaryOverride } from "./engine-install.js";
import type { ProjectContextArgs } from "./capabilities/project-context.js";
import { ENGINE_INSTANCE_ENV, ENGINE_STATE_DIR_ENV, findProjectRoot, type EngineSelection } from "./engine.js";
import { TOOLKIT_VERSION } from "./version.js";
import { parseProfile, resolveSurface } from "./tool-profiles.js";

// The running editor owns its private endpoint and project catalog. Read its
// descriptor on demand so a long-lived client follows editor restarts.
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

export async function editorConnection() {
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

export async function connectToEditor({ url, token }: Connection, signal: AbortSignal) {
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

/** An explicitly selected legacy runtime must never drift to another editor. */
export function prefersLegacyEngine(selection?: EngineSelection): boolean {
  return Boolean(selection?.instanceId || process.env[ENGINE_INSTANCE_ENV] ||
    process.env[ENGINE_STATE_DIR_ENV] !== undefined || engineBinaryOverride() ||
    process.env.SUMMER_HEADLESS_ROUTING === "1");
}

/** CLI diagnostics follow the same target as standalone MCP. Keep explicit
 * legacy pins intact even when an unrelated desktop session is open. */
export function canUseEditorTools(profile = parseProfile(process.env.SUMMER_PROFILE)): boolean {
  return resolveSurface(undefined) === "v4" && profile !== "assets" && !prefersLegacyEngine();
}

export function editorConnectionHint(): string {
  const override = engineBinaryOverride();
  if (override) return `${override.name} selects the legacy engine. For Summer Editor, unset SUMMER_BIN and SUMMER_ENGINE_BINARY in the MCP launcher and restart it.`;
  return "For Summer Editor, open your project and use the default v4 MCP with the full or engine profile.";
}

/** A descriptor alone can be stale. Verify the authenticated MCP handshake. */
export async function probeOpenEditor(): Promise<{ port: number } | undefined> {
  try {
    const connection = await editorConnection();
    const client = await connectToEditor(connection, AbortSignal.timeout(3000));
    await client.close();
    return { port: Number(connection.url.port) };
  } catch {
    return undefined;
  }
}

const projectList = z.object({
  active_project_id: z.string().optional(),
  projects: z.array(z.object({
    project_id: z.string().min(1),
    project_path: z.string().min(1),
    project_name: z.string().optional(),
    active_scene: z.string().optional(),
  })),
});

export async function editorProjectPath(selection?: EngineSelection) {
  return selection?.projectPath || (selection?.cwd && await findProjectRoot(selection.cwd));
}

// Both context reads and scoped tool calls must select the same project.
// The catalog includes recent projects, so its first entry is not a default.
async function selectProject(client: Client, path: string | undefined, signal: AbortSignal) {
  const result = await client.request({
    method: "tools/call", params: { name: "editor_exec", arguments: { op: "project.list", max_chars: 32000 } },
  }, CallToolResultSchema, { signal, timeout: 5000 });
  const first = result.content[0];
  if (result.isError || first?.type !== "text") throw new Error("Could not read the editor project list.");
  const { active_project_id, projects } = projectList.parse(JSON.parse(first.text));
  if (!path) {
    const active = projects.filter(project => project.project_id === active_project_id);
    return active.length === 1 ? active[0] : undefined;
  }
  const canonical = await realpath(resolve(path)).catch(() => undefined);
  if (!canonical) return;
  let match;
  for (const project of projects) {
    const listed = await realpath(project.project_path).catch(() => undefined);
    if (listed && toNamespacedPath(listed) === toNamespacedPath(canonical)) {
      if (match) return;
      match = project;
    }
  }
  return match;
}

export async function editorProjectId(connection: Connection, path: string, signal: AbortSignal) {
  const client = await connectToEditor(connection, signal);
  try {
    return (await selectProject(client, path, signal))?.project_id;
  } finally {
    await client.close();
  }
}

export type EditorContextReader = (
  args: ProjectContextArgs, signal?: AbortSignal,
) => ReturnType<typeof readEditorProjectContext>;

/** Only absence of a live editor allows legacy discovery. After a handshake,
 *  never answer for a different runtime if the selected project is missing. */
export async function readEditorProjectContext(
  selection: EngineSelection | undefined,
  args: ProjectContextArgs,
  signal: AbortSignal = AbortSignal.timeout(8000),
) {
  if (prefersLegacyEngine(selection)) return;
  let client: Client;
  try {
    client = await connectToEditor(await editorConnection(), signal);
  } catch {
    signal.throwIfAborted();
    return;
  }
  try {
    const path = await editorProjectPath(selection);
    const project = await selectProject(client, path || undefined, signal);
    if (!project) {
      return { ok: false as const, code: "not_found", error: path
        ? "Open the requested project in Summer Editor."
        : "Select a project in Summer Editor or specify its directory with --project." };
    }
    const requested = new Set(args.include);
    if (args.settingsPrefix !== undefined || args.settingsPrefixes !== undefined) requested.add("settings");
    return {
      source: "summer-editor",
      projectId: project.project_id,
      projectName: project.project_name || null,
      projectPath: project.project_path,
      currentScene: project.active_scene || null,
      ...(requested.size ? { omitted: [...requested] } : {}),
      guidance: "Use editor_help to find operations and editor_exec to run them in Summer Editor. This read does not bind legacy engine tools.",
    };
  } catch {
    signal.throwIfAborted();
    return { ok: false as const, code: "unavailable", error: "Summer Editor connected but could not return its project list. Retry the read." };
  } finally {
    await client.close();
  }
}
