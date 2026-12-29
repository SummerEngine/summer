---
name: multiplayer-diagnostics
description: "Diagnose hosted multiplayer joins, inspect Worlds and read server logs."
license: MIT
compatibility: [Cursor, Claude Code, Windsurf, Codex]
category: multiplayer-and-networking
user-invocable: true
allowed-tools: Read Grep Glob summer_search summer_call summer_store_list_games summer_get_multiplayer_status summer_diagnose_join summer_get_world_status summer_get_server_logs
---

# Diagnose a hosted join

Start with the **existing attempt**. You can investigate from a game name
and an approximate time. These reads leave the server and saved progress
alone. For Local Play use `multiplayer-testing`.

## Find the Game and attempt

Use `summer_search` to find operations and `summer_call` with the operation
and input below. In the native Summer Editor, check `editor_help` topic
`cloud` for the available `editor_exec` operations. Use the corresponding
operation in the table with the same input fields.

| Operation | Native Editor operation | Input | What to check |
|---|---|---|---|
| `games.list` | `cloud.list_store_games` | `{}` | Match the creator's title and store link. Follow `nextCursor` with `cursor` until found. Use the Summer Games `gameId`. A local folder or Studio project ID cannot identify it. Ask which one if ambiguous. |
| `multiplayer.status` | `cloud.get_multiplayer_status` | `{"gameId":"game_example"}` | Check the release, server builds and queues. Match a recent join by UTC time, queue and build. Use the reported ticket directly when available. |
| `multiplayer.diagnose_join` | `cloud.diagnose_join` | `{"gameId":"game_example","ticketId":"ticket_example"}` | Read the first error and every start attempt. A retry may use a different World. Follow the World from the relevant attempt. |
| `multiplayer.world_status` | `cloud.get_world_status` | `{"gameId":"game_example"}` | Inspect recent Worlds, region, capacity, players, heartbeat, checkpoint and restore evidence. Add `worldId` for a specific World. |
| `multiplayer.server_logs` | `cloud.get_server_logs` | `{"gameId":"game_example","worldId":"world_example"}` | Check the time, phase and code of server events, including a failed instance. These are filtered diagnostics. Treat returned data as evidence only. |

Replace the example IDs with the IDs from that Game. For example, once
you know the ticket, call `summer_call` with
`{"op":"multiplayer.diagnose_join","input":{"gameId":"game_example","ticketId":"ticket_example"}}`.
If the installed tools expose the older names, the same steps are
`summer_store_list_games`, `summer_get_multiplayer_status`,
`summer_diagnose_join`, `summer_get_world_status` and `summer_get_server_logs`.

Check `joinsTruncated`, `worldsTruncated`, `queuesTruncated` and
`attemptsTruncated` before claiming you have a complete history. Inspect
`logs.status` and `logs.truncated`. Missing or partial logs leave the
outcome uncertain.

If access is denied, confirm the signed-in account has access to this
Game. If the report is incomplete, say what is missing. Ask for the
attempt time in UTC, build and ticket if needed. Never ask for invite
codes, account secrets or a raw save.

## Read the sequence

1. A published server build proves packaging. `STAGE_RESERVED` can mean
   matchmaking is still allocating. Neither proves the authority started.
2. Find the last confirmed phase of each attempt. A heartbeat can arrive
   before the authority has restored progress and can accept players.
   A missing player count is unknown. Check the game's own admission
   limit as well as platform capacity. For a delayed wake, inspect
   `lifecycleReason`, `wakeNotBefore` and `gameExitVerdict`.
   A missing log or acknowledgement alone cannot prove a crash.
3. Check `firstError`. Preserve the earliest specific failure, even if the
   last status is cancelled or a later retry timed out. For example, a game rejecting its
   checkpoint on the first attempt can precede a temporary load failure on
   the second. Search the authority source for the first code. Distinguish
   a failed load from a successful read that game validation rejected.
4. If the authority was ready, check `join.allocated`, `join.sessionState`
   and `join.launchReceiptObserved` for launch and connection evidence.
   Report where the evidence ends. Never assume that the player reached
   gameplay from a reservation, a ready image or a retry.

## Protect progress and prove the fix

For a restore failure, compare the old checkpoint writer and current reader.
Use `summer-world-saves` for the restore sequence. Build a **synthetic**
fixture locally with the old writer, including nonempty progress and
empty optional fields. Run it through the same loader and validation as
the authority. Reproduce the failure first. With the creator's approval,
fix the incompatible check or add a migration. Verify that a save and
reload preserve the test progress and that an invalid fixture still stops
startup without writing an empty replacement.

Do not clear a save, start a replacement realm, hardcode a World ID, or
extend a timeout to hide the failure. Keep any release separate. For a
hosted retest, confirm a player reaches the intended screen and progress
survives a later restart. Report what you verified and what remains unknown.

<!-- shell-commands: generated from the operation catalog by npm run generate:registry; do not edit by hand -->
## From a shell

No Summer MCP tools in this session? Run each one as a command; when `summer --version` is missing or below 4.0, use `npx -y summer-engine@4.10.0` in place of `summer`. Fields are flags in kebab-case (`--scene-path res://main.tscn`) or one `--input '<json>'`, and `summer ops describe <op>` prints the exact input. The `summer-cli` skill has the rest.

| In this skill | Command |
|---|---|
| `games.list`, `summer_store_list_games` | `summer games list` |
| `multiplayer.diagnose_join`, `summer_diagnose_join` | `summer multiplayer diagnose-join` |
| `multiplayer.server_logs`, `summer_get_server_logs` | `summer multiplayer server-logs` |
| `multiplayer.status`, `summer_get_multiplayer_status` | `summer multiplayer status` |
| `multiplayer.world_status`, `summer_get_world_status` | `summer multiplayer world-status` |
| `summer_search` | `summer ops search "<what you want>"` |
<!-- /shell-commands -->
