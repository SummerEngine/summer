import { linkSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { getProjectMemorySummary } from "../../project-memory/project-memory.js";
import {
  findProjectRoot,
  formatMemorySummary,
  formatStatusMemoryLine,
  memoryCommand,
  resolveMemoryFilePath,
} from "./memory.js";

let tempDirs: string[] = [];

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "summer-memory-cli-"));
  tempDirs.push(dir);
  write(dir, "project.godot", "[application]\nconfig/name=\"Memory CLI\"\n");
  return dir;
}

function write(project: string, path: string, content: string): void {
  const absolutePath = join(project, ...path.split("/"));
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content, "utf-8");
}

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe("offline Studio game reference", () => {
  const link = { schemaVersion: 1, gameId: "game_123", name: "Private game", environment: "production", platforms: [] };

  async function read(project: string) {
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation(line => void lines.push(String(line)));
    try {
      await memoryCommand.parseAsync(["--project", project, "--json"], { from: "user" });
    } finally {
      log.mockRestore();
    }
    return JSON.parse(lines.join("\n"));
  }

  it("reports only the id and keeps the link out of memory file listings", async () => {
    const project = realpathSync(makeProject());
    const before = await read(project);
    write(project, ".summer/publish.json", JSON.stringify(link));
    const current = await read(project);
    expect(before).not.toHaveProperty("linkedGame");
    expect(current.linkedGame).toEqual({ gameId: "game_123" });
    expect(current.memory.files).toEqual([]);
    expect(JSON.stringify(current)).not.toMatch(/Private game|publish\.json/);
  });

  it("reads an explicitly selected Three.js project without discovering it from unrelated subfolders", async () => {
    const parent = process.platform === "darwin" ? "/tmp" : tmpdir();
    const project = mkdtempSync(join(parent, "summer-web-"));
    tempDirs.push(project);
    write(project, "summer.json", '{"engine":"threejs"}');
    write(project, "package.json", '{"dependencies":{"three":"^0.180.0"}}');
    write(project, ".summer/publish.json", JSON.stringify({ ...link, platforms: ["web"] }));
    expect(findProjectRoot(join(project, ".summer"))).toBeNull();
    expect((await read(project)).linkedGame).toEqual({ gameId: link.gameId });
    expect((await read(realpathSync(project))).linkedGame).toEqual({ gameId: link.gameId });
  });

  it("keeps project memory available with no game hint for invalid or oversized metadata", async () => {
    const project = realpathSync(makeProject());
    write(project, ".summer/GameSoul.md", "# My brief");
    const before = await read(project);
    const invalid = [
      { schemaVersion: 2 }, { environment: "staging" }, { gameId: "game_../../elsewhere" }, { gameId: "game_" },
      { name: "Bad\nname" }, { lastReleaseId: "wrong" }, { lastBuildId: 2 }, { lastPublishedAt: "last week" },
      { lastPublishedAt: "2026-12-29T19:30:00+99:99" }, { name: "\ud800" }, { gameId: "game_" + "1".repeat(124) },
      { platforms: ["android", "android"] }, { platforms: ["mixed"] }, { apiToken: "private-secret" },
    ].map(change => JSON.stringify({ ...link, ...change }));
    for (const data of ["{", JSON.stringify(link) + " ".repeat(16 * 1024), ...invalid]) {
      write(project, ".summer/publish.json", data);
      expect(await read(project)).toEqual(before);
    }
  });

  it("never borrows a different project's game through a linked folder, symlink or hard link", async () => {
    const other = realpathSync(makeProject());
    write(other, ".summer/publish.json", JSON.stringify(link));
    const otherDir = join(other, ".summer");
    const otherFile = join(otherDir, "publish.json");
    const root = realpathSync(makeProject());
    const alias = join(root, "alias");
    symlinkSync(other, alias, "junction");
    expect(await read(alias)).not.toHaveProperty("linkedGame");
    symlinkSync(otherDir, join(root, ".summer"), "junction");
    expect(await read(root)).not.toHaveProperty("linkedGame");
    for (const createLink of [symlinkSync, linkSync]) {
      const project = realpathSync(makeProject());
      mkdirSync(join(project, ".summer"));
      createLink(otherFile, join(project, ".summer", "publish.json"));
      expect(await read(project)).not.toHaveProperty("linkedGame");
    }
  });
});

describe("memory command helpers", () => {
  it("finds a project root from a nested directory", () => {
    const project = makeProject();
    const nested = join(project, "scenes", "level01");
    mkdirSync(nested, { recursive: true });

    expect(findProjectRoot(nested)).toBe(project);
  });

  it("formats a human-readable memory summary", () => {
    const project = makeProject();
    write(project, ".summer/GameSoul.md", "# Memory CLI\n");
    write(
      project,
      ".summer/memory/casting/voices.md",
      `---
priority: locked
---

# Main Voice Cast
`
    );

    const summary = getProjectMemorySummary(project);
    const text = formatMemorySummary(project, summary);

    expect(text).toContain("Project Memory");
    expect(text).toContain(".summer/memory/casting/voices.md");
    expect(text).toContain("locked");
    expect(text).toContain("summer memory show");
  });

  it("formats a compact status line", () => {
    const project = makeProject();
    write(project, ".summer/GameSoul.md", "# Memory CLI\n");
    write(project, ".summer/memory/world/canon.md", "stable: true\n\n# Canon\n");

    expect(formatStatusMemoryLine(getProjectMemorySummary(project))).toBe(
      "Memory: 2 .summer files, 1 memory file, 1 locked"
    );
  });

  it("resolves only files inside .summer", () => {
    const project = makeProject();
    write(project, ".summer/memory/world/canon.md", "# Canon\n");

    expect(resolveMemoryFilePath(project, ".summer/memory/world/canon.md")).toBe(
      join(project, ".summer", "memory", "world", "canon.md")
    );
    expect(() => resolveMemoryFilePath(project, "../project.godot")).toThrow(
      /inside.*\.summer/
    );
  });

  it("refuses a symlink inside .summer that points outside it", () => {
    const project = makeProject();
    write(project, "secrets.md", "# not memory\n");
    write(project, ".summer/memory/world/canon.md", "# Canon\n");
    symlinkSync(join(project, "secrets.md"), join(project, ".summer", "escape.md"));

    expect(() => resolveMemoryFilePath(project, "escape.md")).toThrow(/symlink|inside.*\.summer/);
    // A link that stays inside .summer is fine.
    symlinkSync(
      join(project, ".summer", "memory", "world", "canon.md"),
      join(project, ".summer", "alias.md")
    );
    expect(resolveMemoryFilePath(project, "alias.md")).toBe(join(project, ".summer", "alias.md"));
  });

  it("accepts the Windows-style .summer\\ prefix", () => {
    const project = makeProject();
    write(project, ".summer/GameSoul.md", "# Brief\n");
    expect(resolveMemoryFilePath(project, ".summer\\GameSoul.md")).toBe(
      join(project, ".summer", "GameSoul.md")
    );
  });
});
