import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand } from "./deploy.js";

// Real OS child, through Commander. No build, shared dist, private kit or network.
describe.skipIf(process.platform === "win32")("summer deploy", () => {
  let root: string;
  let project: string;
  let publisher: string;
  let record: string;
  const savedExitCode = process.exitCode;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "summer deploy ")));
    project = join(root, "creator game");
    mkdirSync(project);
    publisher = join(root, "trusted publisher.cjs");
    record = join(project, "child.json");
    writeFileSync(publisher, `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync("child.json", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),
  management: process.env.SUMMER_MANAGEMENT_TOKEN ?? null }));
if (process.env.TEST_WAIT) setInterval(() => {}, 1000);
else process.exitCode = Number(process.env.TEST_EXIT ?? "0");
`, { mode: 0o755 });
    vi.spyOn(process, "cwd").mockReturnValue(project);
    vi.stubEnv("SUMMER_MANAGED_PUBLISHER", publisher);
    vi.stubEnv("SUMMER_MANAGEMENT_TOKEN", "fixture-management");
    vi.stubEnv("SUMMER_TOKEN", "fixture-toolkit");
    vi.stubEnv("TEST_WAIT", undefined);
    vi.stubEnv("TEST_EXIT", undefined);
    vi.spyOn(console, "log").mockImplementation(() => {});
    process.exitCode = undefined;
    deployCommand.exitOverride().configureOutput({ writeErr: () => {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = savedExitCode;
    rmSync(root, { recursive: true, force: true });
  });

  function parse(args: string[] = []) {
    for (const option of deployCommand.options) {
      deployCommand.setOptionValueWithSource(option.attributeName(), option.defaultValue, "default");
    }
    return deployCommand.parseAsync(args, { from: "user" });
  }
  const observation = () => JSON.parse(readFileSync(record, "utf8"));
  const staging = ["--managed", "--installation", "staging"];

  it("runs the trusted path with spaces from project cwd and asserts staging alongside the unchanged manifest", async () => {
    const manifest = '{"installation":"staging","gameId":"fixture"}\n';
    writeFileSync(join(project, "summer.deploy.json"), manifest);
    await parse();
    expect(observation()).toEqual({ args: staging, cwd: project, management: "fixture-management" });
    expect(readFileSync(join(project, "summer.deploy.json"), "utf8")).toBe(manifest);
    expect(process.exitCode).toBe(0);
    expect(console.log).not.toHaveBeenCalled();
  });

  it("forwards named options literally, preserves failure status and does not repurpose Toolkit credentials", async () => {
    vi.stubEnv("SUMMER_MANAGEMENT_TOKEN", undefined);
    vi.stubEnv("TEST_EXIT", "37");
    const flags = ["--game-id", "game-fixture", "--server-entry", "authority/my game.ts; touch unexpected",
      "--web-build-script", "build:web", "--world-id", "island", "--max-players", "8"];
    await parse(flags);
    expect(observation()).toEqual({ args: [...staging, ...flags], cwd: project, management: null });
    expect(process.exitCode).toBe(37);
    expect(console.log).not.toHaveBeenCalled();
    expect(existsSync(join(project, "unexpected"))).toBe(false);
    expect(existsSync(join(project, "summer.deploy.json"))).toBe(false);
  });

  it("leaves the no-manifest server and World defaults to the publisher", async () => {
    await parse(["--game-id", "game-fixture"]);
    expect(observation().args).toEqual([...staging, "--game-id", "game-fixture"]);
  });

  it("refuses missing/relative publisher configuration without project, PATH or npm fallback", async () => {
    writeFileSync(join(project, "publish.py"), readFileSync(publisher), { mode: 0o755 });
    writeFileSync(join(project, "package.json"), JSON.stringify({ scripts: { deploy: "./publish.py" } }));
    writeFileSync(join(project, "summer.deploy.json"), JSON.stringify({ publisher: join(project, "publish.py") }));
    vi.stubEnv("PATH", `${project}:${process.env.PATH}`);
    for (const configured of [undefined, "publish.py", join(root, "missing")]) {
      vi.stubEnv("SUMMER_MANAGED_PUBLISHER", configured);
      await expect(parse()).rejects.toThrow(/SUMMER_MANAGED_PUBLISHER/);
    }
    expect(existsSync(record)).toBe(false);
  });

  it("rejects production overrides and excess arguments before starting the child", async () => {
    await expect(parse(["--installation", "production"])).rejects.toMatchObject({ code: "commander.unknownOption" });
    await expect(parse(["--", "--installation", "production"])).rejects.toMatchObject({ code: "commander.excessArguments" });
    expect(existsSync(record)).toBe(false);
  });

  it("reports a missing interpreter without false success", async () => {
    writeFileSync(publisher, "#!/missing/interpreter\n");
    await expect(parse()).rejects.toThrow(/ENOENT/);
    expect(console.log).not.toHaveBeenCalled();
  });

  it("forwards termination to the real child, removes handlers and re-raises its signal", async () => {
    vi.stubEnv("TEST_WAIT", "1");
    const originalListeners = process.listeners("SIGTERM");
    // Only intercept the final self-signal so Vitest survives. ChildProcess.kill is real.
    const selfKill = vi.spyOn(process, "kill").mockReturnValue(true);
    const pending = parse();
    await vi.waitFor(() => expect(existsSync(record)).toBe(true));
    const forward = process.listeners("SIGTERM").find((handler) => !originalListeners.includes(handler))!;
    forward("SIGTERM");
    await pending;
    expect(process.exitCode).toBe(143);
    expect(selfKill).toHaveBeenCalledWith(process.pid, "SIGTERM");
    expect(process.listeners("SIGTERM")).toEqual(originalListeners);
  });
});
