import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureMcpEngineSelection, createMcpServer } from "./server.js";
import { resolveToolSelection } from "./tool-surface.js";
import { dispatchTool } from "../core/capabilities/tool-dispatch.js";
import { setSummerDirForTests } from "../core/store.js";

let dir: string;
const cleanup: Array<() => Promise<void>> = [];
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "standalone-editor-")));
  for (const key of [
    "SUMMER_ENGINE_STATE_DIR", "SUMMER_ENGINE_INSTANCE_ID", "SUMMER_ENGINE_PROJECT",
    "SUMMER_BIN", "SUMMER_ENGINE_BINARY", "SUMMER_HEADLESS_ROUTING", "SUMMER_EDITOR_CHAT",
    "SUMMER_MCP_HTTP_URL", "SUMMER_MCP_HTTP_TOKEN",
  ]) vi.stubEnv(key, undefined);
  vi.stubEnv("SUMMER_AUTO_LAUNCH", "0");
  vi.stubEnv("SUMMERD_DIR", dir);
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  configureMcpEngineSelection({ cwd: dir });
  vi.stubEnv("SUMMER_NO_TELEMETRY", "1");
  setSummerDirForTests(join(dir, ".summer"));
  await mkdir(join(dir, "tmp"));
  await mkdir(join(dir, ".summer", "instances"), { recursive: true });
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  configureMcpEngineSelection(undefined);
  setSummerDirForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function agent(profile = "engine") {
  const job = { ok: true, status: "running", job: { id: "generation-1" } };
  const cloud = { call: async () => ({ content: [{ type: "text", text: JSON.stringify(job) }] }) };
  const { server } = createMcpServer(resolveToolSelection({ profile }, {}), { surface: "v4", cloud });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "agent", version: "1" });
  await server.connect(b);
  await client.connect(a);
  cleanup.push(async () => { await client.close(); await server.close(); });
  return client;
}

function project(id: string, path: string, active = false) {
  return {
    project_id: id, project_path: path, project_name: `Game ${id}`,
    active_scene: `res://${id}.tscn`, is_active: active, is_running: true,
  };
}

async function openEditor(list = JSON.stringify({ active_project_id: "chosen", projects: [project("chosen", dir, true)] })) {
  let changes = 0;
  const server = createServer(async (req, res) => {
    // The legacy instance shares the fixture port, with a distinct project identity.
    if (req.url?.startsWith("/api/")) {
      const data = req.url.startsWith("/api/health")
        ? { ok: true, engine: "summer", version: "0.5.42", instanceId: "legacy", projectIdHash: "legacy-hash" }
        : { ok: true, data: { projectName: "Legacy Game", projectPath: join(dir, "tmp") } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
      return;
    }
    if (req.headers.authorization !== "Bearer test-only") { res.writeHead(401).end(); return; }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    if (id === undefined) { res.writeHead(202).end(); return; }
    const url = new URL(req.url!, "http://localhost");
    let result;
    if (method === "initialize") {
      result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "summer-editor", version: "1" } };
    } else if (params.arguments.op === "project.list") {
      result = { content: [{ type: "text", text: list }] };
    } else if (params.arguments.op === "lost-result") {
      changes++;
      req.socket.destroy();
      return;
    } else {
      result = { content: [{ type: "text", text: url.pathname }, { type: "image", mimeType: "image/png", data: "cGl4ZWxz" }] };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  await writeFile(join(dir, "tmp", "mcp-http-bridge.json"), JSON.stringify({ base_url: "http://127.0.0.1:" + address.port + "/mcp", token: "test-only" }));
  // Even if discovery falls back to api-port it can only reach this disposable fixture.
  await writeFile(join(dir, ".summer", "api-port"), String(address.port));
  return { changes: () => changes, port: address.port };
}

it("keeps cloud generation available while an editor opens and disconnects in the same agent session", async () => {
  const client = await agent();
  const help = () => client.callTool({ name: "editor_help", arguments: { topic: "scene" } });
  const generate = () => client.callTool({ name: "summer_call", arguments: { op: "assets.generate_image", input: { prompt: "a tree" } } });
  expect((await help()).isError).toBe(true);
  expect((await generate()).content).toEqual([expect.objectContaining({ text: expect.stringContaining("generation-1") })]);
  await openEditor();
  expect((await help()).content).toContainEqual({ type: "image", mimeType: "image/png", data: "cGl4ZWxz" });
  await rm(join(dir, "tmp", "mcp-http-bridge.json"));
  expect((await help()).isError).toBe(true);
  expect((await generate()).content).toEqual([expect.objectContaining({ text: expect.stringContaining("generation-1") })]);
});

it("honors the selected project and never repeats an edit after losing its result", async () => {
  const client = await agent();
  const editor = await openEditor();
  configureMcpEngineSelection({ projectPath: dir });
  const exec = (op: string) => client.callTool({ name: "editor_exec", arguments: { op } });
  expect((await exec("scene.inspect")).content).toContainEqual({ type: "text", text: "/mcp/projects/chosen" });
  expect((await exec("lost-result")).content).toEqual([expect.objectContaining({ text: expect.stringContaining("editor_outcome_unknown") })]);
  expect(editor.changes()).toBe(1);
  configureMcpEngineSelection({ projectPath: join(dir, "tmp") });
  expect((await exec("lost-result")).isError).toBe(true);
  expect(editor.changes()).toBe(1);
});

it("keeps the assets-only tool list free of editor calls", async () => {
  const client = await agent("assets");
  const names = (await client.listTools()).tools.map(t => t.name);
  expect(names).not.toContain("editor_help");
  expect(names).not.toContain("editor_exec");
});

async function context(client: Client, viaCall = false, input: Record<string, unknown> = {}) {
  const reply = await client.callTool(viaCall
    ? { name: "summer_call", arguments: { op: "engine.get_project_context", input } }
    : { name: "summer_get_project_context", arguments: input });
  const [first] = reply.content as { type: string; text: string }[];
  expect(first.type).toBe("text");
  return JSON.parse(first.text);
}

it.each(["summer_get_project_context", "summer_call", "CLI dispatch"])(
  "%s selects the active Editor project even when it is listed second",
  async (entry) => {
    const client = await agent();
    await openEditor(JSON.stringify({
      active_project_id: "chosen",
      projects: [project("other", join(dir, "tmp")), project("chosen", dir, true)],
    }));
    async function read(input: Record<string, unknown> = {}) {
      if (entry === "CLI dispatch") return dispatchTool("get-project-context", input);
      const reply = await context(client, entry === "summer_call", input);
      expect(reply.ok).toBe(true);
      return reply.result;
    }
    const expected = {
      source: "summer-editor", projectId: "chosen", projectPath: dir, projectName: "Game chosen",
      currentScene: "res://chosen.tscn", guidance: expect.stringMatching(/\S/),
    };
    expect(await read()).toMatchObject(expected);
    const include = ["settings", "scene_tree", "capabilities"];
    expect(await read({ include })).toMatchObject({ ...expected, omitted: expect.arrayContaining(include) });
  },
);

it("reads only the moved project's production game ID across local MCP and CLI without changing the link", async () => {
  const original = join(dir, "original");
  const moved = join(dir, "moved");
  const gameId = "game_example_project";
  const link = JSON.stringify({
    schemaVersion: 1, gameId, name: "Private title", environment: "production", platforms: ["web", "windows"],
    lastReleaseId: "release_private", lastBuildId: "build_private", lastPublishedAt: "2026-12-29T20:10:00Z",
  });
  await mkdir(join(original, ".summer"), { recursive: true });
  await writeFile(join(original, "project.godot"), "config_version=5\n");
  await writeFile(join(original, ".summer", "publish.json"), link);
  await rename(original, moved);
  const file = join(moved, ".summer", "publish.json");
  await openEditor(JSON.stringify({
    active_project_id: "other",
    projects: [project("other", dir, true), project("chosen", moved)],
  }));
  configureMcpEngineSelection({ projectPath: moved });
  vi.stubEnv("SUMMER_ENGINE_PROJECT", moved);
  const client = await agent();
  for (const reply of [(await context(client)).result, (await context(client, true)).result,
    await dispatchTool("get-project-context", {})]) {
    expect(reply.linkedGame).toEqual({ gameId });
    expect(JSON.stringify(reply)).not.toMatch(/Private title|release_private|build_private|lastPublishedAt|publish\.json/);
  }
  expect(await readFile(file, "utf8")).toBe(link);
  // Losing the link mid-session must not leave the previous game selected.
  await writeFile(file, JSON.stringify({ ...JSON.parse(link), token: "private-secret" }));
  const invalid = await context(client);
  expect(invalid).toMatchObject({ ok: true, result: { projectId: "chosen" } });
  expect(invalid.result).not.toHaveProperty("linkedGame");
  expect(JSON.stringify(invalid)).not.toContain("private-secret");
});

it("requires both local Summer web project files before returning a linked game", async () => {
  const client = await agent();
  await openEditor();
  await writeFile(join(dir, ".summer", "publish.json"), JSON.stringify({
    schemaVersion: 1, gameId: "game_web", name: "Web", environment: "production", platforms: ["web"],
  }));
  await writeFile(join(dir, "package.json"), '{"dependencies":{"three":"^0.180.0"}}');
  expect((await context(client)).result).not.toHaveProperty("linkedGame");
  await writeFile(join(dir, "summer.json"), '{"engine":"threejs"}');
  expect((await context(client)).result.linkedGame).toEqual({ gameId: "game_web" });
  await rm(join(dir, "package.json"));
  expect((await context(client)).result).not.toHaveProperty("linkedGame");
});

it("matches a pinned non-active folder by real path and never substitutes the active project", async () => {
  const client = await agent();
  const pinned = join(dir, "tmp");
  const alias = join(dir, "alias");
  await symlink(pinned, alias, "junction");
  await openEditor(JSON.stringify({
    active_project_id: "active",
    projects: [project("active", dir, true), project("pinned", pinned)],
  }));
  configureMcpEngineSelection({ projectPath: alias });
  vi.stubEnv("SUMMER_ENGINE_PROJECT", alias);
  const expected = { source: "summer-editor", projectId: "pinned", projectPath: pinned };
  expect(await context(client)).toMatchObject({ ok: true, result: expected });
  expect(await dispatchTool("get-project-context", {})).toMatchObject(expected);

  const unlisted = join(dir, "unlisted");
  await mkdir(unlisted);
  configureMcpEngineSelection({ projectPath: unlisted });
  vi.stubEnv("SUMMER_ENGINE_PROJECT", unlisted);
  expect(await context(client, true)).toMatchObject({ ok: false, error: { code: "not_found" } });
  await expect(dispatchTool("get-project-context", {})).rejects.toMatchObject({ result: { code: "not_found" } });
});

it("refuses ambiguous folder pins on both context reads and editor operations", async () => {
  const client = await agent();
  const editor = await openEditor(JSON.stringify({
    active_project_id: "active",
    projects: [project("active", dir, true), project("duplicate", dir)],
  }));
  configureMcpEngineSelection({ projectPath: dir });
  vi.stubEnv("SUMMER_ENGINE_PROJECT", dir);
  expect(await context(client)).toMatchObject({ ok: false, error: { code: "not_found" } });
  await expect(dispatchTool("get-project-context", {})).rejects.toMatchObject({ result: { code: "not_found" } });
  const edit = await client.callTool({ name: "editor_exec", arguments: { op: "lost-result" } });
  expect(edit.isError).toBe(true);
  expect(editor.changes()).toBe(0);
});

it.each([
  ["no active project", "", "not_found"],
  ["missing active ID", "missing", "not_found"],
  ["ambiguous active ID", "duplicate", "not_found"],
  ["truncated project list", "truncated", "unavailable"],
])("rejects %s instead of taking the first project", async (_, active, code) => {
  const client = await agent();
  const projects = [project("first", dir), project("duplicate", join(dir, "tmp"), active === "duplicate")];
  if (active === "duplicate") projects.push(project("duplicate", dir, true));
  await openEditor(active === "truncated" ? '{"projects":[\n--- TRUNCATED' : JSON.stringify({ active_project_id: active, projects }));
  for (const viaCall of [false, true]) {
    expect(await context(client, viaCall)).toMatchObject({ ok: false, error: { code } });
  }
  await expect(dispatchTool("get-project-context", {})).rejects.toMatchObject({ result: { code } });
});

it("keeps an explicit legacy instance bound even while native Summer Editor is open", async () => {
  const client = await agent();
  const { port } = await openEditor();
  await writeFile(join(dir, ".summer", "instances", "legacy.json"), JSON.stringify({
    schemaVersion: 1, instanceId: "legacy", pid: process.pid, port, token: "legacy-only",
    projectIdHash: "legacy-hash", resourceRoot: join(dir, "tmp"), heartbeatAt: Date.now() / 1000,
  }));
  configureMcpEngineSelection({ instanceId: "legacy" });
  vi.stubEnv("SUMMER_ENGINE_INSTANCE_ID", "legacy");
  const expected = { projectName: "Legacy Game", boundProjectIdHash: "legacy-hash" };
  expect(await context(client)).toMatchObject({ ok: true, result: expected });
  expect(await dispatchTool("get-project-context", {})).toMatchObject(expected);
});
