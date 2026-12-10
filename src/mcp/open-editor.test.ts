import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureMcpEngineSelection, createMcpServer } from "./server.js";
import { resolveToolSelection } from "./tool-surface.js";
import { setSummerDirForTests } from "../core/store.js";

let dir: string;
const cleanup: Array<() => Promise<void>> = [];
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "standalone-editor-")));
  vi.stubEnv("SUMMERD_DIR", dir);
  vi.stubEnv("SUMMER_NO_TELEMETRY", "1");
  setSummerDirForTests(join(dir, ".summer"));
  await mkdir(join(dir, "tmp"));
});
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  configureMcpEngineSelection(undefined);
  setSummerDirForTests(null);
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

async function openEditor() {
  let changes = 0;
  const server = createServer(async (req, res) => {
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
      result = { content: [{ type: "text", text: JSON.stringify({ projects: [{ project_id: "chosen", project_path: dir }] }) }] };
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
  return { changes: () => changes };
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
