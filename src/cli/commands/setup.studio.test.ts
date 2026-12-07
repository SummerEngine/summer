import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { configureAgentMcp } from "../../installer/agent-config.js";
import { resolveInstallLocation } from "../../installer/skill-locations.js";
import { mcpCommand } from "../../mcp/command.js";
import { setupCommand } from "./setup.js";

vi.mock("../../installer/version-check.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../installer/version-check.js")>();
  return { ...actual, resolveDefaultChannel: vi.fn(async () => ({ channel: "latest" })) };
});

const startMcpServer = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../mcp/server.js", () => ({ startMcpServer }));

const scratch = mkdtempSync(join(tmpdir(), "summer-setup-studio-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => {
  delete process.env.SUMMER_STUDIO_CLI;
  process.exitCode = undefined;
  startMcpServer.mockClear();
});

/** A stand-in for the `summer` command Summer Studio installs. */
function installStudio(): string {
  const path = join(scratch, "summer");
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      'case "$1" in',
      '  --version) echo "summer 1.4.2 (proto v7, engine-proto v3)" ;;',
      `  doctor) echo '{"ok":true,"checks":[{"name":"daemon","status":"ok","summary":"summerd is running"},{"name":"auth","status":"warn","summary":"Not signed in.","next":"Run summer login."}]}' ;;`,
      "  mcp) exit 7 ;;",
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n")
  );
  chmodSync(path, 0o755);
  process.env.SUMMER_STUDIO_CLI = path;
  return path;
}

function resetOptions(command: Command): void {
  for (const option of command.options) command.setOptionValueWithSource(option.attributeName(), option.defaultValue, "default");
}

async function setup(args: string[]): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  try {
    resetOptions(setupCommand);
    await setupCommand.parseAsync(args, { from: "user" });
  } finally {
    log.mockRestore();
  }
  return JSON.parse(lines.slice(lines.findIndex((line) => line.startsWith("{"))).join("\n")) as Record<string, unknown>;
}

const posixOnly = process.platform === "win32" ? describe.skip : describe;

posixOnly("summer setup on a machine with Summer Studio", () => {
  it("points the agent at Studio's own MCP server and installs no library skills", async () => {
    const studio = installStudio();
    const json = await setup(["claude-code", "--yes", "--no-games", "--json"]);

    expect(json.ok).toBe(true);
    expect(json.config).toMatchObject({ studioCli: studio, server: { command: studio, args: ["mcp"] } });
    const { path } = await configureAgentMcp({ agent: "claude-code", scope: "user", print: true });
    const written = readFileSync(path, "utf-8");
    expect(written).toContain(studio);
    expect(written).not.toContain("summer-engine@");

    expect(json.skills).toMatchObject({ status: "skipped" });
    expect(existsSync(join(resolveInstallLocation("claude-code", "user").path, "using-summer", "SKILL.md"))).toBe(false);
  });

  it("reports Studio's own health checks", async () => {
    installStudio();
    const json = await setup(["codex", "--yes", "--no-games", "--json"]);
    const doctor = json.doctor as { ok: boolean; checks: { id: string; status: string; message: string }[] };
    expect(doctor.ok).toBe(true);
    expect(doctor.checks).toEqual([
      { id: "studio-daemon", label: "daemon", status: "ok", message: "summerd is running" },
      { id: "studio-auth", label: "auth", status: "warning", message: "Not signed in. Next: Run summer login." },
    ]);
  });
});

posixOnly("summer mcp on a machine with Summer Studio", () => {
  it("hands the session to Studio's MCP server instead of starting its own", async () => {
    installStudio();
    await mcpCommand.parseAsync([], { from: "user" });
    expect(process.exitCode).toBe(7);
    expect(startMcpServer).not.toHaveBeenCalled();
  });

  it("starts its own server when Studio is not installed", async () => {
    process.env.SUMMER_STUDIO_CLI = join(scratch, "no-such-summer");
    await mcpCommand.parseAsync([], { from: "user" });
    expect(startMcpServer).toHaveBeenCalledOnce();
  });
});
