import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findStudioCli, parseStudioDoctor, runStudioMcp, studioCliCandidates } from "./studio-cli.js";

const scratch = mkdtempSync(join(tmpdir(), "summer-studio-cli-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** An executable that answers the way a program named `summer` would. */
function program(name: string, body: string): string {
  const path = join(scratch, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

const posixOnly = process.platform === "win32" ? it.skip : it;

describe("where Summer Studio's summer command is looked for", () => {
  it("is ~/.local/bin on Linux, with the app bundle as well on macOS", () => {
    expect(studioCliCandidates({ env: {}, platform: "linux", home: "/home/ada" })).toEqual(["/home/ada/.local/bin/summer"]);
    const mac = studioCliCandidates({ env: {}, platform: "darwin", home: "/Users/ada" });
    expect(mac[0]).toBe("/Users/ada/.local/bin/summer");
    expect(mac).toContain("/Applications/Summer Studio.app/Contents/MacOS/summer");
  });

  it("is Studio's own folder under LOCALAPPDATA on Windows", () => {
    expect(studioCliCandidates({ env: { LOCALAPPDATA: "C:\\Users\\ada\\AppData\\Local" }, platform: "win32", home: "C:\\Users\\ada" })).toEqual([
      "C:\\Users\\ada\\AppData\\Local\\SummerStudioEditor\\current\\bin\\summer.exe",
    ]);
    expect(studioCliCandidates({ env: {}, platform: "win32", home: "C:\\Users\\ada" })).toEqual([]);
  });

  it("is only the path SUMMER_STUDIO_CLI names when that is set", () => {
    expect(studioCliCandidates({ env: { SUMMER_STUDIO_CLI: " /opt/studio/summer " }, platform: "linux", home: "/home/ada" })).toEqual(["/opt/studio/summer"]);
  });
});

describe("telling Summer Studio's summer from another program of that name", () => {
  posixOnly("takes a command that answers --version the way Studio does", () => {
    const studio = program("studio-summer", 'echo "summer 1.4.2 (proto v7, engine-proto v3)"');
    expect(findStudioCli({ env: { SUMMER_STUDIO_CLI: studio } })).toEqual({ path: studio, version: "1.4.2" });
  });

  posixOnly("passes over this package's own summer, which prints a bare version", () => {
    const npmSummer = program("npm-summer", 'echo "4.9.2"');
    expect(findStudioCli({ env: { SUMMER_STUDIO_CLI: npmSummer } })).toBeNull();
  });

  posixOnly("passes over a command that fails or is missing", () => {
    expect(findStudioCli({ env: { SUMMER_STUDIO_CLI: program("broken-summer", "exit 3") } })).toBeNull();
    expect(findStudioCli({ env: { SUMMER_STUDIO_CLI: join(scratch, "no-such-summer") } })).toBeNull();
  });

  it("takes the first place that holds Studio's command", () => {
    const found = findStudioCli({
      env: {},
      platform: "darwin",
      home: "/Users/ada",
      isFile: (path) => path !== "/Users/ada/.local/bin/summer",
      versionLine: (path) => (path === "/usr/local/bin/summer" ? "4.9.2" : "summer 2.0.0 (proto v8, engine-proto v3)"),
    });
    expect(found).toEqual({ path: "/Applications/Summer Studio.app/Contents/MacOS/summer", version: "2.0.0" });
  });
});

describe("handing an MCP session to Summer Studio", () => {
  posixOnly("runs `summer mcp` and ends with its exit code", async () => {
    const studio = program("mcp-summer", '[ "$1" = "mcp" ] && exit 7; exit 1');
    await expect(runStudioMcp({ path: studio, version: "1.0.0" })).resolves.toBe(7);
  });

  it("ends with a failure when the command cannot be started", async () => {
    await expect(runStudioMcp({ path: join(scratch, "no-such-summer"), version: "1.0.0" })).resolves.toBe(1);
  });
});

describe("reading Summer Studio's doctor report", () => {
  it("keeps each check with its state and next step", () => {
    const result = parseStudioDoctor(
      JSON.stringify({
        ok: false,
        checks: [
          { name: "daemon", status: "ok", summary: "summerd is running" },
          { name: "auth", status: "warn", summary: "Not signed in.", next: "Run `summer login`." },
          { name: "engine", status: "fail", summary: "No engine installed." },
        ],
      })
    );
    expect(result.ok).toBe(false);
    expect(result.summary).toEqual({ ok: 1, warnings: 1, failures: 1 });
    expect(result.checks.map((check) => [check.id, check.status])).toEqual([
      ["studio-daemon", "ok"],
      ["studio-auth", "warning"],
      ["studio-engine", "fail"],
    ]);
    expect(result.checks[1].message).toBe("Not signed in. Next: Run `summer login`.");
  });

  it("reports a failure when there is no readable report", () => {
    for (const stdout of ["", "not json", "{}"]) {
      const result = parseStudioDoctor(stdout);
      expect(result.ok).toBe(false);
      expect(result.checks).toHaveLength(1);
    }
  });
});
