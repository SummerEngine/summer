import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function serveTestEditor(dir: string, list: string, cleanup: Array<() => Promise<void>>) {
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
