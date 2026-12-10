---
name: driving-the-editor-ui
description: "Drive the editor UI by name: run actions, clear blocking dialogs, switch screens, read a dock."
---

# Driving the Editor UI

## Studio 1.0 GPUI editor & file-first workflow

Summer Studio 1.0 uses a native GPUI desktop shell with a **file-first**
authoring model:

- Edit `.tscn` scenes, `.tres` resources, `.gd` scripts, `project.godot`, and
  `export_presets.cfg` directly on disk (`summerd` refreshes caches and
  hot-reloads the live viewport).
- Run Studio editor actions through the Command Palette (`⌘K` / `Ctrl+K`) or
  `editor_exec` (`editor.command`, `runtime.control`, `viewport.capture`,
  `project.export_dialog`, `navigation.publish`, `settings.runtime`).
- Do **not** look for legacy Godot editor docks (`FileSystem dock`, `Scene dock`,
  `Inspector dock`, `Import dock`, `Animation panel`, `Output panel`, `Project →
  Project Settings`, or `EditorSettings`) in Studio 1.0.

The `summer_ui_actions`, `summer_ui_tree`, `summer_ui_activate`, and
`summer_ui_screenshot` tools below apply **only** when connected to a legacy
editor surface that exposes those UI ops. Even there, the editor UI is **not**
where scene work happens: use direct file edits (Studio 1.0) or dedicated scene
and setting tools first.

## UI work vs scene work — decide first

Nodes, properties, placement, lighting, materials, and project settings belong
in files (`.tscn`, `.tres`, `project.godot`) or dedicated tools
(`scene-scripting`, `summer_run_script`, `summer_project_setting`,
`summer_world_snapshot` / `summer_snapshot_diff` / `summer_screenshot`).
Clicking through editor UI controls to change data is slower, less reliable, and
unverifiable.

Use UI ops only for interactive editor actions that have no file or dedicated
tool equivalent:

| Ask | Route |
|---|---|
| Open Export Build, Publish, or Settings in Studio 1.0 | `editor.command` (`project.export_dialog`, `navigation.publish`, `settings.runtime`) or Command Palette (`⌘K` / `Ctrl+K`) |
| Run a named action on a legacy UI surface | `summer_ui_actions mode:"invoke"` by name |
| "Something is blocking the editor" / tool calls return `modal_open` | the blocking-dialog pattern below |
| Inspect a scene node or resource | Read the `.tscn`/`.tres` file, or call `summer_inspect_node` / `scene.inspect` |
| "Change the main scene setting" | Edit `project.godot` directly or call `summer_project_setting` — never click through a dialog |
| "Move the player to (0, 1, 0)" | Edit the `.tscn` or call `summer_set_prop` / `summer_run_script` — scene work, never UI |

## The ladder

1. **Dedicated tool** (`summer_project_setting`, `summer_open_scene`, `summer_select_node`, `summer_save_scene`, …). If one exists, the UI ops are the wrong layer.
2. **Named action** — `summer_ui_actions mode:"list" filter:"<word>"` to find the exact `name`, then `mode:"invoke" action_name:"<name>"`. The event takes the same path the shortcut key would, so the editor's own handlers run.
3. **Tree + activate** — `summer_ui_tree` to find a control's `path`, `summer_ui_activate` to press / toggle / select a tab / set text / set a value through the control's own input path.
4. **Pixels** — `summer_ui_screenshot`, only to look. There is no coordinate click anywhere in this surface: if a thing is visible it is in the tree, and the tree is what activation takes.

Each rung costs more tokens and is less deterministic than the one above it. Do not start at 3 because it feels general.

## The blocking-dialog pattern

An exclusive dialog (Project Settings, a confirmation, an unsaved-changes prompt) makes the root window drop input; every mutating UI op then answers `modal_open` with the `blocking_dialog`, and other editor operations may stall as `still_queued`.

1. `summer_ui_tree root:"dialogs"` → read `blocking`, `blocking_dialog {title, path, class}`, and the dialog's `text` and `buttons` (`kind: ok | cancel | custom`, `enabled`).
2. Decide with the user in view. `button:"cancel"` is the safe close and the default; `"ok"` or a custom button text confirms whatever the dialog asks — only when that is what the user wants.
3. `summer_ui_activate action:"dismiss_dialog" path:"<blocking_dialog.path>"` (or `title:"<title>"`).
4. Read back: the result's `visible_after` must be `false`, and `summer_ui_tree root:"dialogs"` must show `blocking:false`. `visible_after:true` means the dialog re-validated and stayed up — read it again with `root:"dialog:<title>"` instead of retrying blindly.

A dialog the human would have to click through, you also have to click through — nothing here bypasses one.

## Switching screens and reading UI state (legacy UI ops only)

On legacy editor builds that expose `summer_ui_activate` and `summer_ui_tree`:

- Switch main editor mode with `summer_ui_activate path:"main_screen" action:"select_tab" value:"3D"` (`2D`, `3D`, `Script`, `Game`, case-insensitive). A `not_handled` result (`invoked:true, handled:false`) usually means the wrong mode is active.
- Read a control subtree with `summer_ui_tree` (`root:"dialogs"` or `root:"path:<path>"` with `depth`/`limit`); `children_truncated:true` plus `child_count` shows where a cut happened.
- Paths and auto-names (`@Panel@123`) are stable within a session only. Re-read the tree before activating; never persist a path across sessions.
- On Studio 1.0's GPUI shell, use `editor_exec` (`runtime.control`, `scene.inspect`, `viewport.capture`, `editor.command`) and direct file reads instead.

## The deny-list

The engine refuses, with `denied_action`, anything that ends or replaces the session or deletes without the human's confirmation: `editor/file_quit`, `editor/quit_to_project_list`, `editor/reload_current_project`, `scene_tree/delete_no_confirm`, every `project_manager/*` name — and buttons or menu items whose label quits, reloads the project, or closes the editor. `summer_ui_actions mode:"list"` marks them `denied:true`. Do not attempt them and do not route around them by path; tell the user what was asked and leave that click to them. File-dialog paths that leave the project (`..`, `user://`, `~`, absolute paths outside `res://`) are refused as `denied_path`.

## Verification — read back, never assume

- An invoke succeeded when its **effect** is observable: a dialog appears in `root:"dialogs"`, a dock's `summer_ui_tree` changes, or — for anything scene-level — `summer_snapshot_diff` / `summer_get_scene_tree` show it. `invoked:true` alone proves the event was dispatched, not that anything happened.
- `summer_ui_activate` returns `state` **after** the action from the same node (`checked`, `current_tab`, `text`, `value`, `freed:true` if the action freed it). Cite it.
- A screenshot proves appearance only. A control's exact state is in the tree.
- `engine_lacks_op` means the build predates these ops: nothing was sent. Use the dedicated tools for the outcome, or ask the user to click, and say so.

## Failure taxonomy — what to do

| `failure_reason` | Means | Next |
|---|---|---|
| `unknown_action` (+`close_matches`) | no such name | pick one of the matches, or `mode:"list"` with a filter |
| `denied_action` | safety list | stop; hand the click to the user |
| `modal_open` (+`blocking_dialog`) | exclusive dialog eats input | blocking-dialog pattern |
| `not_handled` | dispatched, no receiver | switch main screen / reveal the owning panel, retry |
| `not_visible` / `disabled` / `obscured` | control exists but cannot take the event | reveal it, satisfy the precondition, or dismiss what covers it |
| `unsupported_control` (+`supported_actions`) | class not driven this way | use the listed action, or a named action (MenuBar) |
| `no_activation_path` | no hover and no focus reached the button | the named action instead |
| `tab_not_found` / `button_not_found` / `ambiguous_dialog` | wrong or ambiguous name | use the listed `tabs` / `buttons` / `candidates` verbatim |
| `no_renderer` | headless editor, no pixels | `summer_ui_tree`; pixels need a display |

**Related skills:** `scene-scripting` and `verifying-scenes` own the scene loop this skill deliberately stays out of; `verification-before-completion` carries the done-claiming rules; `headless-scripting` is the route when there is no editor UI at all.

<!-- shell-commands: generated from the operation catalog by npm run generate:registry; do not edit by hand -->
## From a shell

No Summer MCP tools in this session? Run each one as a command; when `summer --version` is missing or below 4.0, use `npx -y summer-engine@latest` in place of `summer`. Fields are flags in kebab-case (`--scene-path res://main.tscn`) or one `--input '<json>'`, and `summer ops describe <op>` prints the exact input. The `summer-cli` skill has the rest.

| In this skill | Command |
|---|---|
| `summer_get_scene_tree` | `summer engine get-scene-tree` |
| `summer_inspect_node` | `summer engine inspect-node` |
| `summer_ui_actions` | `summer engine list-ui-actions`, `summer engine invoke-ui-action` |
| `summer_open_scene` | `summer engine open-scene` |
| `summer_project_setting` | `summer engine project-setting` |
| `summer_run_script` | `summer engine run-script` |
| `summer_save_scene` | `summer engine save-scene` |
| `summer_screenshot` | `summer engine screenshot` |
| `summer_select_node` | `summer engine select-node` |
| `summer_set_prop` | `summer engine set-prop` |
| `summer_snapshot_diff` | `summer engine snapshot-diff` |
| `summer_ui_activate` | `summer engine ui-activate` |
| `summer_ui_screenshot` | `summer engine ui-screenshot` |
| `summer_ui_tree` | `summer engine ui-tree` |
| `summer_world_snapshot` | `summer engine world-snapshot` |
<!-- /shell-commands -->
