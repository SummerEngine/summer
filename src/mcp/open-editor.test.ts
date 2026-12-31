import { serveTestEditor } from "../test-helpers/open-editor.js";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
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
    "SUMMER_MCP_HTTP_URL", "SUMMER_MCP_HTTP_TOKEN", "SUMMER_SURFACE", "SUMMER_PROFILE",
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

function openEditor(list = JSON.stringify({ active_project_id: "chosen", projects: [project("chosen", dir, true)] })) {
  return serveTestEditor(dir, list, cleanup);
}

it("routes an agent from legacy tools to native Play and diagnostics without launching a second engine", async () => {
  const client = await agent("full");
  await openEditor();
  const intro = client.getInstructions()?.slice(0, 512);
  expect(intro).toContain("editor_exec");
  expect(await context(client)).toMatchObject({ ok: true, result: { source: "summer-editor" } });
  for (const [name, args, expected] of [
    ["summer_play", {}, /editor_exec.*runtime\.control/],
    ["summer_call", { op: "engine.play", input: { players: 2 } }, /editor_help.*runtime\.control/],
    ["summer_get_script_errors", { path: "res://hero.gd" }, /diagnostics.*compile/i],
    ["summer_call", { op: "engine.get_script_errors", input: { path: "res://hero.gd" } }, /diagnostics.*compile/i],
    ["summer_get_scene_tree", {}, /editor_help.*editor_exec/],
  ] as const) {
    const reply = await client.callTool({ name, arguments: args });
    expect(reply.structuredContent).toMatchObject({
      ok: false,
      error: { code: "unsupported", retry: "no", next: { say: expect.stringMatching(expected) } },
    });
  }
  for (const args of [{ op: "runtime.control", args: { action: "play" } }, { op: "diagnostics" }]) {
    const live = await client.callTool({ name: "editor_exec", arguments: args });
    expect(live.isError).not.toBe(true);
    expect(live.content).toContainEqual({ type: "text", text: "/mcp" });
  }
  const preview = await client.callTool({ name: "summer_call", arguments: { op: "engine.play", input: {}, dryRun: true } });
  expect(preview.structuredContent).toMatchObject({ ok: true, status: "dry_run" });
});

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
