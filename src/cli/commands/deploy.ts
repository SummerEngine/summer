import { Command } from "commander";
import { constants } from "node:os";
import { runManagedDeploy, type ManagedDeployOptions } from "../../core/managed-deploy.js";

export const deployCommand = new Command("deploy")
  .description("Deploy an existing Node authority and browser game to private/team managed staging")
  .allowExcessArguments(false)
  .option("--game-id <game>", "existing staging Game ID (required without summer.deploy.json)")
  .option("--server-entry <path>", "managed Node entry relative to the project (publisher default: authority/managed.ts)")
  .option("--web-build-script <name>", "project web build script for the publisher to run")
  .option("--world-id <world>", "World definition name for the publisher")
  .option("--max-players <count>", "maximum players per World, validated by the publisher")
  .addHelpText("after", `
Run from your creator project's root. Reads summer.deploy.json by default, or:
  summer deploy --game-id GAME --server-entry authority/managed.ts

Set SUMMER_MANAGED_PUBLISHER to the absolute executable path of your trusted
team kit's tools/publish.py. This public package does not include the private
publisher or discover it through PATH, project settings or npm deploy scripts.

Always invokes: <configured publisher> --managed --installation staging
Requires an existing free private/team staging Game. A complete original store
draft goes through the usual store checks on first deploy. If a field is missing,
complete the draft in Studio and retry this version. An active listing is reused.

Requires Linux x86-64, Python 3.11+, Node 22.13+ and the documented source toolchain
or reviewed prebuilt packager (SUMMER_MANAGED_NODE_TOOLKIT). Private kit guide:
https://github.com/SummerEngine/summer-platform/blob/9226020df92feff5fd26190195f87f55e4bfa2db/docs/managed-node-deploy.md

Use the publisher's separate staging management sign-in: SUMMER_MANAGEMENT_TOKEN
from your secret manager, or its email/password terminal flow. Toolkit/store OAuth
tokens are not management credentials. Never put sign-ins in args or project files.

Stdio and exit status/signals are preserved. The publisher prints the restricted
canonical URL only after verified success; follow its stderr recovery guidance.
`)
  .action(async (options: ManagedDeployOptions) => {
    const { code, signal } = await runManagedDeploy(options);
    if (signal) {
      process.exitCode = 128 + constants.signals[signal];
      process.kill(process.pid, signal);
    } else {
      process.exitCode = code ?? 1;
    }
  });
