---
name: onboard
description: Start this repo from a fresh clone and connect Claude Code to it over MCP. Use when the user asks how to start, run or set up the repo.
---

# Onboarding a new user from Claude Code

If the user asks how to start this repo, start it, set it up, or similar — follow this flow exactly. The goal is to get them from clone → running workspace → MCP-connected → `list_marketplace` in as few steps as possible, inside a SINGLE Claude Code session. Do NOT guess commands or URLs; read the dev server's own banner output.

1. **Install deps + start the stack.** Run `pnpm install`, then start the dev stack in the background with `pnpm dev:win` on Windows or `pnpm dev` on macOS/Linux. Use a background shell so the logs keep streaming. The dev script auto-seeds missing `INTEGRATION_ENCRYPTION_KEY` and `DATABASE_URL` in `.env` — do NOT write or overwrite those yourself.
2. **Wait for the startup banner.** Poll the shell output (BashOutput / similar) until you see the `🚀 Maskin is running` banner printed by `apps/dev`. It appears after `PG NOTIFY bridge started` and the S3/container init lines. Don't tell the user anything is ready before you see this banner.
3. **Extract the ready-made MCP command from the banner.** The banner prints a copy-pasteable `claude mcp add maskin -e API_BASE_URL=... -e API_KEY=ank_... -e WORKSPACE_ID=... -- pnpm --filter @maskin/mcp start` line with real credentials (the dev bootstrap auto-provisions a `dev@local` actor + `My Workspace` on a fresh DB, or looks up an existing actor if the DB already has one). Parse that exact line from the log output — do NOT reconstruct it by hand.
4. **Run that exact `claude mcp add` command** for the user so the MCP server gets wired into Claude Code.
5. **Reload plugins to pick up the new MCP server in this session** by running `/reload-plugins`. This is critical — it makes the Maskin MCP tools (including `list_marketplace`) available immediately without closing and reopening Claude Code.
6. **Call `list_marketplace` with no args to see the loop menu.** Do NOT wait for the user to paste a starter prompt. Call the `list_marketplace` MCP tool with no arguments (or just `workspace_id`). It returns a numbered list of marketplace loops with ids and descriptions. Read that list back to the user and ask (a) which loop they want to install and (b) whether they want to rename the workspace. Then call `install_loop` with `{ loop_id: "<id from the list>", workspace_name: "<name if they want to rename, else omit>" }`.
7. **Relay the "Connect your Claude subscription" prompt.** When `install_loop` installs a loop, its response includes a block directing the user to `<frontendUrl>/<workspaceId>/settings/keys` to import their Claude Pro/Max credentials — agent sessions cannot run without them. Render that prompt as written and wait for the user to confirm before kicking off the pipeline.

Don't skip steps 2 or 5. The API key and workspace id only exist after the dev server boots and the auto-bootstrap runs; and without `/reload-plugins` the MCP tools won't be callable in the current session.
