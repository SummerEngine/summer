/**
 * Summer Studio's own `summer` command.
 *
 * Summer Studio installs a native `summer` next to itself and serves its MCP
 * server with `summer mcp`. When that command is on the machine, an agent
 * should talk to it: setup points the agent's MCP entry at it, and `mcp`
 * hands a session to it.
 *
 * Another program can be named `summer` (this package is one), so a candidate
 * counts only when it answers `--version` the way Summer Studio's does.
 */

import { spawn, spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { DoctorCheck, DoctorResult, DoctorStatus } from "./capabilities/doctor.js";

/** Summer Studio prints `summer <version> (proto v<n>, engine-proto v<n>)`. */
const STUDIO_VERSION_LINE = /^summer (\S+) \(proto v\d+/;
const PROBE_TIMEOUT_MS = 5000;

export interface StudioCli {
  /** Absolute path of Summer Studio's `summer` command. */
  path: string;
  /** The Studio version it reported. */
  version: string;
}

export interface StudioCliDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  isFile?: (path: string) => boolean;
  /** The first line `<path> --version` prints, or null when it cannot be run. */
  versionLine?: (path: string) => string | null;
}

function isFileOnDisk(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readVersionLine(path: string): string | null {
  const run = spawnSync(path, ["--version"], { encoding: "utf-8", timeout: PROBE_TIMEOUT_MS, windowsHide: true });
  if (run.error || run.status !== 0) return null;
  return run.stdout.split(/\r?\n/, 1)[0]?.trim() ?? null;
}

/**
 * Where Summer Studio puts its `summer` command, most specific first.
 * `SUMMER_STUDIO_CLI` names one exact path and replaces the list.
 */
export function studioCliCandidates(deps: StudioCliDeps = {}): string[] {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const override = env.SUMMER_STUDIO_CLI?.trim();
  if (override) return [override];
  if (platform === "win32") {
    const local = env.LOCALAPPDATA?.trim();
    return local ? [win32.join(local, "SummerStudioEditor", "current", "bin", "summer.exe")] : [];
  }
  const home = deps.home ?? homedir();
  const candidates = [posix.join(home, ".local", "bin", "summer")];
  if (platform === "darwin") {
    candidates.push(
      "/usr/local/bin/summer",
      "/Applications/Summer Studio.app/Contents/MacOS/summer",
      posix.join(home, "Applications", "Summer Studio.app", "Contents", "MacOS", "summer")
    );
  }
  return candidates;
}

/** Summer Studio's `summer` command on this machine, or null when Studio is not installed. */
export function findStudioCli(deps: StudioCliDeps = {}): StudioCli | null {
  const isFile = deps.isFile ?? isFileOnDisk;
  const versionLine = deps.versionLine ?? readVersionLine;
  for (const path of studioCliCandidates(deps)) {
    if (!isFile(path)) continue;
    const version = STUDIO_VERSION_LINE.exec(versionLine(path) ?? "")?.[1];
    if (version) return { path, version };
  }
  return null;
}

/**
 * Run Summer Studio's MCP server in place of this one: its stdin and stdout
 * are the agent's, and its exit code becomes ours.
 */
export function runStudioMcp(studio: StudioCli): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(studio.path, ["mcp"], { stdio: "inherit", windowsHide: true });
    const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
    const onInterrupt = forward("SIGINT");
    const onTerminate = forward("SIGTERM");
    process.on("SIGINT", onInterrupt);
    process.on("SIGTERM", onTerminate);
    const finish = (code: number) => {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
      resolve(code);
    };
    child.on("error", (error) => {
      console.error(`Summer Studio's MCP server could not start (${studio.path}): ${error.message}`);
      finish(1);
    });
    child.on("exit", (code, signal) => finish(code ?? (signal ? 1 : 0)));
  });
}

interface StudioDoctorCheck {
  name?: unknown;
  status?: unknown;
  summary?: unknown;
  next?: unknown;
}

function studioStatus(status: unknown): DoctorStatus {
  if (status === "ok") return "ok";
  return status === "warn" || status === "warning" ? "warning" : "fail";
}

/** Summer Studio's own health checks (`summer doctor --json`), in this package's doctor shape. */
export function parseStudioDoctor(stdout: string): DoctorResult {
  let checks: DoctorCheck[];
  try {
    const report = JSON.parse(stdout) as { checks?: StudioDoctorCheck[] };
    if (!Array.isArray(report.checks)) throw new Error("no checks");
    checks = report.checks.map((check) => {
      const name = typeof check.name === "string" ? check.name : "check";
      const summary = typeof check.summary === "string" ? check.summary : "";
      const next = typeof check.next === "string" && check.next ? ` Next: ${check.next}` : "";
      return { id: `studio-${name}`, label: name, status: studioStatus(check.status), message: `${summary}${next}`.trim() };
    });
  } catch {
    checks = [
      {
        id: "studio-doctor",
        label: "Summer Studio",
        status: "fail",
        message: "Summer Studio's `summer doctor --json` gave no readable report. Run `summer doctor` to see why.",
      },
    ];
  }
  const count = (status: DoctorStatus) => checks.filter((check) => check.status === status).length;
  const failures = count("fail");
  return { ok: failures === 0, checks, summary: { ok: count("ok"), warnings: count("warning"), failures } };
}

export function runStudioDoctor(studio: StudioCli): DoctorResult {
  const run = spawnSync(studio.path, ["doctor", "--json"], { encoding: "utf-8", timeout: 30_000, windowsHide: true });
  return parseStudioDoctor(run.error ? "" : run.stdout);
}
