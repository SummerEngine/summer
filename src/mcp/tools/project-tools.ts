import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ASSET_POLICIES,
  GAME_TASK_MODES,
  GAME_TASK_TARGETS,
  VERIFICATION_LEVELS,
  buildGameTaskPlan,
} from "../../core/capabilities/game-task-plan.js";
import { buildAgentPlaybook as buildCoreAgentPlaybook } from "../../core/capabilities/agent-playbook.js";
import {
  buildProjectContext,
  projectContextInputShape,
  resolveMainScene,
} from "../../core/capabilities/project-context.js";
import { getCachedBootDriftNotice } from "../boot-notice.js";
import { appendMcpLogEvent } from "../../core/mcp-log.js";
import type { EditorContextReader } from "../../core/open-editor.js";
import { withEngine } from "./with-engine.js";
import { bindInputAction } from "../../core/capabilities/input-map.js";
import { importUrls } from "../../core/capabilities/video-ogv.js";

import { asRecord, stringFrom, type JsonRecord } from "../../core/util/json.js";

// One skew log line per MCP process — the warning itself stays in every
// summer_get_project_context payload.
let capabilitySkewLogged = false;

function logCapabilitySkewOnce(warning: string): void {
  if (capabilitySkewLogged) return;
  capabilitySkewLogged = true;
  appendMcpLogEvent("mcp:capability_skew", { warning });
  process.stderr.write(
    `[summer-mcp] ${JSON.stringify({ event: "mcp:capability_skew", warning })}\n`
  );
}

function pickString(record: JsonRecord | null, keys: string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = stringFrom(record[key]);
    if (value) return value;
  }
  return null;
}

function getScenePathFromSceneState(sceneState: unknown): string | null {
  const root = asRecord(sceneState);
  return (
    pickString(asRecord(root?.provenance), ["scenePath", "scene_path"]) ??
    pickString(asRecord(root?.data), ["scenePath", "scene_path"]) ??
    null
  );
}

/**
 * The agent playbook lives in core (src/core/capabilities/agent-playbook.ts)
 * so this tool, the MCP prompt below, and `summer tool get-agent-playbook`
 * share ONE implementation. The MCP surface contributes the boot drift notice
 * it owns. Exported for tests.
 */
export function buildAgentPlaybook(options: ProjectToolsOptions = {}): Record<string, unknown> {
  return buildCoreAgentPlaybook({
    summerUpdateNotice: getCachedBootDriftNotice()?.text ?? null,
    engine: options.engine,
  });
}

export function renderAgentPlaybook(options: ProjectToolsOptions = {}): string {
  return JSON.stringify(buildAgentPlaybook(options), null, 2);
}

/** What the session's profile serves. `engine: false` (the assets profile)
 *  turns the playbook and the task plan into their no-engine versions. */
export interface ProjectToolsOptions {
  engine?: boolean;
  editorContext?: EditorContextReader;
}

/**
 * Register the playbook as an MCP PROMPT as well, so hosts that surface
 * prompts (prompt pickers, slash commands) get the operating guide natively
 * without knowing to call the tool. Same content, second doorway.
 */
export function registerPlaybookPrompt(server: McpServer, options: ProjectToolsOptions = {}): void {
  server.registerPrompt(
    "summer_agent_playbook",
    {
      title: options.engine === false ? "Summer assets playbook" : "Summer Engine agent playbook",
      description:
        options.engine === false
          ? "Operating guide for the Summer assets tools without Summer Engine: ask what the asset is for, reuse before generating, confirm spend, check the preview, hand over the file."
          : "AI-first operating guide for the Summer Engine MCP tools: observe-first loop, screenshot before/after every mutation, content routing (reuse -> import -> generate -> script last), physical invariants, cost rules, verification ritual, honesty rules, and recovery steps.",
    },
    async () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              (options.engine === false
                ? "Work with the Summer assets tools by this playbook for the rest of the session:\n\n"
                : "Operate Summer Engine by this playbook for the rest of the session:\n\n") +
              renderAgentPlaybook(options),
          },
        },
      ],
    })
  );
}

export function registerProjectTools(server: McpServer, options: ProjectToolsOptions = {}): void {
  server.tool(
    "summer_start_game_task",
    `Start here for any substantial AI game-building task.

Takes the user's goal and returns the recommended Summer workflow: skill routes,
MCP tool groups, host-file boundaries, asset policy, user confirmation gates,
and verification steps. This is the router before deep skills and before
mutating the project.`,
    {
      goal: z.string().describe("The user's game-building goal or task."),
      mode: z
        .enum(GAME_TASK_MODES)
        .default("auto")
        .describe("Optional task mode override."),
      target: z
        .enum(GAME_TASK_TARGETS)
        .default("auto")
        .describe("Optional content/system target override."),
      assetPolicy: z
        .enum(ASSET_POLICIES)
        .default("ask-before-paid-generation")
        .describe("How aggressively to use paid asset generation."),
      verification: z
        .enum(VERIFICATION_LEVELS)
        .default("full")
        .describe("How much engine verification the agent should plan for."),
    },
    async ({ goal, mode, target, assetPolicy, verification }) => ({
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            buildGameTaskPlan({
              goal,
              mode,
              target,
              assetPolicy,
              verification,
              engine: options.engine,
            }),
            null,
            2
          ),
        },
      ],
    })
  );

  server.tool(
    "summer_get_agent_playbook",
    `AI-first operating guide for Summer Engine MCP.

Call this at the start of a fresh chat before touching scenes.
It returns the observe-first loop, content routing (reuse -> import ->
generate -> script), physical invariants, cost rules, the verification
ladder, honesty rules, anti-patterns, and recovery steps.`,
    {},
    async () => ({
      content: [
        {
          type: "text" as const,
          text: renderAgentPlaybook(options),
        },
      ],
    })
  );

  server.tool(
    "summer_get_project_context",
    `Check which project is selected before editing.

If linkedGame.gameId is present, verify the exact production game with games.get
using the signed-in account. A local link never authorizes publishing.

In standalone v4, a running Summer Editor returns source "summer-editor", projectId,
projectName, projectPath and currentScene. Use editor_help to discover its operations
and editor_exec to run them. Requested legacy blocks appear in omitted. This read
does not bind legacy engine tools.

On the legacy engine this binds the session and returns a compact summary including
- project name and project path, current scene path, main scene path
- sceneSummary: the open scene's root node and node count (not its tree)
- health: the engine's scalar status fields plus capability COUNTS
- projectMemory: the .summer summary — GameSoul/build-plan/memory files and
  \`pin\` (.summer/project.json: which template at which commit started this
  project, toolkit version, created_at)
- warnings: capabilitySkewWarning (only when the engine build and this CLI
  have drifted apart — non-fatal; explains upcoming 'unknown op' failures),
  rebindError, summerUpdateNotice
- omitted: how to ask for each heavy block that was left out

Legacy heavy blocks are opt-in with include: 'scene_tree' (the open scene's tree, up
to 200 nodes; for one subtree prefer summer_world_snapshot path_prefix),
'capabilities' (the engine's full op lists), 'settings' (project settings in
project.data.entries, trimmed to the curated default groups: application/,
display/window/, the project's input/ actions, default gravity,
rendering/renderer/, the 2D default texture filter; the trim is declared in
settingsTruncated / totalSettings / settingsPrefixesIncluded /
settingsPrefixesExcluded). settingsPrefixes (e.g. ["audio/", "layer_names/"])
or settingsPrefix read other settings groups and imply 'settings'.`,
    projectContextInputShape,
    async (args, extra) => {
      const editor = await options.editorContext?.(args, extra.signal);
      if (editor) {
        return {
          ...("error" in editor ? { isError: true } : {}),
          content: [{ type: "text" as const, text: JSON.stringify(editor) }],
        };
      }
      return withEngine(async (client) =>
        // ONE builder for both faces (core/capabilities/project-context.ts);
        // the MCP surface contributes the boot drift notice it owns and logs
        // a capability skew once per process.
        buildProjectContext(client, args, {
          summerUpdateNotice: getCachedBootDriftNotice()?.text ?? null,
          onCapabilitySkew: logCapabilitySkewOnce,
        })
      );
    }
  );

  server.tool(
    "summer_open_main_scene",
    `Open the project's configured main scene from project settings.

Safer than guessing scene names like main.tscn/Main.tscn.
Call this when you get "no scene open".`,
    {},
    async () =>
      withEngine(async (client) => {
        const projectState = await client.getProjectState();
        const mainScene = resolveMainScene(projectState);
        if (!mainScene) {
          throw new Error(
            "Could not resolve application/run/main_scene from project state. Call `summer_get_project_context` and open a scene explicitly."
          );
        }
        return client.executeOps([{ op: "OpenScene", path: mainScene }]);
      })
  );

  server.tool(
    "summer_project_setting",
    `Set a project setting in project.godot. Common settings:
- "application/config/name" — project name
- "application/run/main_scene" — main scene path
- "rendering/renderer/rendering_method" — "forward_plus", "mobile", or "gl_compatibility"
- "display/window/size/viewport_width" — window width
- "display/window/size/viewport_height" — window height
- "physics/3d/default_gravity" — gravity value (float)`,
    {
      key: z.string().describe("Setting key path, e.g. 'application/config/name'"),
      value: z.union([z.string(), z.number(), z.boolean()]).describe("Setting value"),
    },
    async ({ key, value }) =>
      withEngine(async (client) =>
        client.executeOps([{ op: "ProjectSetting", key, value }])
      )
  );

  server.tool(
    "summer_input_map_bind",
    `Set up input controls. Creates the action if it doesn't exist, then binds events to it.

Event format:
- Keyboard: { type: "key", key: "W" } or { type: "key", key: "Space" }
- Mouse button: { type: "mouse_button", button: 1 } (1=left, 2=right, 3=middle)
- Common keys: "W", "A", "S", "D", "Space", "Shift", "E", "Escape", "Up", "Down", "Left", "Right"

Example: Bind jump to Space and W:
  name: "jump", events: [{ type: "key", key: "Space" }, { type: "key", key: "W" }]`,
    {
      name: z.string().describe("Action name, e.g. 'jump', 'move_forward', 'interact'"),
      events: z.array(z.record(z.unknown())).describe("Array of input event objects"),
    },
    async ({ name, events }) =>
      withEngine(async (client) => bindInputAction(client, name, events))
  );

  server.tool(
    "summer_get_scene_tree",
    `Get a scene tree. Pass scenePath to read that exact in-memory/open scene;
omit it only when you intentionally want the currently visible editor scene.
Scene mutations load their explicit target, so a follow-up targeted read does
not require OpenScene.

The engine defaults to depth 2 and limit 200 nodes and SILENTLY truncates
deeper hierarchies (the response then carries truncated: true and a visited
count lower than the real node count). Pass an explicit depth (e.g. 10) to
read a full tree — a 102-node scene returns only 61 nodes at the defaults.`,
    {
      scenePath: z.string().optional().describe("Exact res:// scene path to inspect"),
      depth: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Maximum tree depth to walk. Engine default is 2 — pass a larger value for deep hierarchies."),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Maximum number of nodes to return. Engine default is 200."),
    },
    async ({ scenePath, depth, limit }) =>
      withEngine(async (client) => {
        if (depth === undefined && limit === undefined) {
          return client.getSceneState(scenePath);
        }
        // The engine honors depth/limit ONLY on targeted (scene=) reads; an
        // untargeted read is served from a pre-published snapshot built with
        // the defaults, and its query params are dropped. Resolve the current
        // scene path first so depth/limit actually take effect.
        let target = scenePath;
        if (!target) {
          const snapshot = await client.getSceneState();
          target = getScenePathFromSceneState(snapshot) ?? undefined;
          if (!target) {
            const record = asRecord(snapshot);
            return {
              ...(record ?? { snapshot }),
              depthLimitApplied: false,
              note: "depth/limit were IGNORED: the current scene path could not be resolved, and the engine only honors depth/limit on scene-targeted reads. Pass scenePath explicitly to apply them.",
            };
          }
        }
        return client.getSceneState(target, { depth, limit });
      })
  );

  server.tool(
    "summer_import_from_url",
    `Download a file from a public HTTPS URL and import it into the project. Triggers Godot's full import pipeline — generates .import files, extracts textures from .glb models, creates materials.

Use this for:
- 3D models (.glb, .gltf, .obj)
- Textures (.png, .jpg, .webp)
- Audio (.ogg, .wav, .mp3)
- Video (.mp4, .mov, .webm, .ogv): Summer Engine plays only Ogg Theora, so any other video is converted to .ogv first and lands at the path with .ogv; the answer names it.

Use a public HTTPS URL on port 443. The engine refuses HTTP, local/private addresses and URL credentials with unsafe_url.

The path is auto-inferred from the URL filename if not specified. After import, the asset is immediately usable in scenes.`,
    {
      url: z.string().describe("Public HTTPS URL on port 443; local/private addresses and URL credentials are refused."),
      path: z.string().optional().describe("Target path in project, e.g. 'res://assets/player.glb'. Auto-inferred from URL if omitted."),
    },
    async ({ url, path }) =>
      withEngine(async (client) => importUrls(client, [{ url, ...(path ? { path } : {}) }], { batch: false }))
  );

  server.tool(
    "summer_import_from_url_batch",
    "Download multiple files from public HTTPS URLs in one operation. Performs a single filesystem scan after all downloads, which is faster than importing one at a time. A video (.mp4, .mov, .webm) is converted to Ogg Theora first and lands at its path with .ogv. Use public HTTPS URLs on port 443. The engine refuses HTTP, local/private addresses and URL credentials with unsafe_url.",
    {
      imports: z.array(z.object({
        url: z.string().describe("Public HTTPS URL on port 443; local/private addresses and URL credentials are refused."),
        path: z.string().describe("Target path in project"),
      })).describe("Array of {url, path} objects"),
    },
    async ({ imports }) =>
      withEngine(async (client) => importUrls(client, imports, { batch: true }))
  );
}
