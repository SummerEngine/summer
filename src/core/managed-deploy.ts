import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

export interface ManagedDeployOptions {
  gameId?: string;
  serverEntry?: string;
  webBuildScript?: string;
  worldId?: string;
  maxPlayers?: string;
}

/** Only the creator selects executable code. Never discover it in the project or PATH. */
export async function runManagedDeploy(options: ManagedDeployOptions): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
}> {
  const publisher = process.env.SUMMER_MANAGED_PUBLISHER;
  if (!publisher || !isAbsolute(publisher) || publisher.includes("\0")) {
    throw new Error("Set SUMMER_MANAGED_PUBLISHER to the absolute path of your trusted team publisher executable. See summer deploy --help for the private platform kit requirements.");
  }
  try {
    if (!(await stat(publisher)).isFile()) throw new Error("not a file");
    await access(publisher, constants.X_OK);
  } catch {
    throw new Error("SUMMER_MANAGED_PUBLISHER must name an existing executable file from your trusted team platform kit. Check the path and execute permission; see summer deploy --help.");
  }

  // The publisher treats installation as an assertion, including against a manifest.
  // It owns project validation, management sign-in, packaging, release and URL verification.
  const args = ["--managed", "--installation", "staging"];
  for (const [flag, value] of [
    ["--game-id", options.gameId],
    ["--server-entry", options.serverEntry],
    ["--web-build-script", options.webBuildScript],
    ["--world-id", options.worldId],
    ["--max-players", options.maxPlayers],
  ] as const) {
    if (value !== undefined) args.push(flag, value);
  }

  return new Promise((resolve, reject) => {
    // Inherit descriptors so prompts still see the terminal and stdout belongs to
    // the publisher. Do not read Toolkit/store tokens or translate credentials.
    const child = spawn(publisher, args, { cwd: process.cwd(), stdio: "inherit", shell: false });
    const forwards = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => {
      const forward = () => { child.kill(signal); };
      process.on(signal, forward);
      return { signal, forward };
    });
    const cleanup = () => {
      for (const { signal, forward } of forwards) process.off(signal, forward);
    };
    child.once("error", (error: NodeJS.ErrnoException) => {
      cleanup();
      reject(new Error(`Could not start the configured managed publisher (${error.code ?? "spawn failed"}). Check its executable, interpreter and platform kit prerequisites; see summer deploy --help.`));
    });
    child.once("close", (code, signal) => {
      cleanup();
      resolve({ code, signal });
    });
  });
}
