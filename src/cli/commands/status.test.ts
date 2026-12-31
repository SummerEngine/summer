import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveAuthToken, saveUserInfo } from "../../core/auth.js";
import { setConfigValue } from "../../core/config.js";
import { setSummerDirForTests, writeStoreText } from "../../core/store.js";
import { runLogout } from "./logout.js";
import { readStatus, runStatus } from "./status.js";
import { serveTestEditor } from "../../test-helpers/open-editor.js";

const cleanup: Array<() => Promise<void>> = [];
let root = "";
const originalToken = process.env.SUMMER_TOKEN;
const originalGateway = process.env.SUMMER_GATEWAY_URL;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "summer-status-test-"));
  setSummerDirForTests(join(root, ".summer"));
  vi.stubEnv("SUMMERD_DIR", root);
  for (const key of ["SUMMER_SURFACE", "SUMMER_PROFILE", "SUMMER_ENGINE_INSTANCE_ID", "SUMMER_ENGINE_STATE_DIR", "SUMMER_BIN", "SUMMER_ENGINE_BINARY", "SUMMER_HEADLESS_ROUTING"]) {
    vi.stubEnv(key, undefined);
  }
  delete process.env.SUMMER_TOKEN;
  delete process.env.SUMMER_GATEWAY_URL;
});

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
  setSummerDirForTests(null);
  if (originalToken === undefined) delete process.env.SUMMER_TOKEN;
  else process.env.SUMMER_TOKEN = originalToken;
  if (originalGateway === undefined) delete process.env.SUMMER_GATEWAY_URL;
  else process.env.SUMMER_GATEWAY_URL = originalGateway;
  await rm(root, { recursive: true, force: true });
});

async function statusLines(): Promise<string[]> {
  const lines: string[] = [];
  await runStatus((message) => lines.push(message));
  return lines;
}

describe("summer status auth line", () => {
  it("reports SUMMER_TOKEN as the credential in effect, not the stored identity", async () => {
    await saveAuthToken("file-token");
    await saveUserInfo({ id: "user-1", email: "stored@example.com" });
    process.env.SUMMER_TOKEN = "env-token";

    const lines = await statusLines();
    expect(lines).toContain("  Auth: SUMMER_TOKEN (env) — logout does not affect it");
    expect(lines.join("\n")).not.toContain("stored@example.com");
  });

  it("stays up when user.json is corrupt", async () => {
    await saveAuthToken("file-token");
    await writeStoreText("user.json", "{not json");

    const auth = (await statusLines()).find((line) => line.startsWith("  Auth:"));
    expect(auth).toMatch(/Logged in \(identity unreadable: .*not valid JSON/);
  });

  it("points a signed-out user at the npx login hint and the configured gateway", async () => {
    await setConfigValue("gateway.url", "https://staging.example");

    const lines = await statusLines();
    expect(lines).toContain("        Run: npx -y summer-engine@latest login");
    expect(lines).toContain("        Or: https://staging.example/login");
    expect(lines.join("\n")).not.toContain("npx summer-engine");
  });
});

it("reports a live Editor without an api-token and rejects a stale descriptor", async () => {
  // Use the production location under the suite's isolated home, including
  // %LOCALAPPDATA% on Windows. There is no SUMMERD_DIR on a normal install.
  vi.stubEnv("SUMMERD_DIR", undefined);
  const data = process.platform === "win32" ? process.env.LOCALAPPDATA!
    : process.platform === "darwin" ? join(homedir(), "Library", "Application Support")
    : join(homedir(), ".local", "share");
  const dir = join(data, "Summer", "editor");
  await mkdir(join(dir, "tmp"), { recursive: true });
  await mkdir(join(dir, ".summer"), { recursive: true });
  const { port } = await serveTestEditor(dir, "{}", cleanup);
  expect((await readStatus()).engine).toMatchObject({ state: "running", source: "summer-editor", port });
  const lines = await statusLines();
  expect(lines.join("\n")).toMatch(/Summer Editor.*editor_exec/);
  expect(lines.join("\n")).not.toMatch(/api-token|test-only|summer run/);
  await writeFile(join(dir, "tmp", "mcp-http-bridge.json"), JSON.stringify({
    base_url: `http://127.0.0.1:${port}/mcp`, token: "expired",
  }));
  expect((await readStatus()).engine.state).toBe("not_running");
});

it.each(["SUMMER_ENGINE_BINARY", "SUMMER_BIN"])("explains %s without switching an explicit target to another editor", async key => {
  await mkdir(join(root, "tmp"));
  await mkdir(join(root, ".summer"), { recursive: true });
  const { port } = await serveTestEditor(root, "{}", cleanup);
  vi.stubEnv(key, join(root, "summerengine.exe"));
  expect((await statusLines()).join("\n")).toContain(key);
  expect((await readStatus()).engine.state).toBe("not_running");
  await writeFile(join(root, ".summer", "api-token"), "legacy-only");
  expect((await readStatus()).engine).toEqual({ state: "running", port, version: "0.5.42" });
});

describe("summer status --json", () => {
  it("reports the same facts as the text, as one object", async () => {
    await setConfigValue("gateway.url", "https://staging.example");
    expect(await readStatus()).toEqual({
      auth: { signedIn: false, loginUrl: "https://staging.example/login" },
      engine: { state: "not_running" },
    });
    await saveAuthToken("file-token");
    await saveUserInfo({ id: "user-1", email: "stored@example.com" });
    expect((await readStatus()).auth).toEqual({ signedIn: true, source: "stored", email: "stored@example.com" });
  });
});

describe("summer logout with SUMMER_TOKEN", () => {
  it("says the env token still applies", async () => {
    await saveAuthToken("file-token");
    process.env.SUMMER_TOKEN = "env-token";

    const lines: string[] = [];
    await runLogout((message) => lines.push(message));
    expect(lines[0]).toBe("Logged out. Stored auth tokens cleared.");
    expect(lines[1]).toContain("SUMMER_TOKEN is set");
    expect(lines[1]).toContain("logout does not affect it");
  });
});
