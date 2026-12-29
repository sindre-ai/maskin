# Known Pitfalls Registry

A living registry of bugs that have been fixed before and should be checked for in new code. Each line below is a title and when to check it. Before writing code that matches one, **read its full entry** (linked) — it holds the fix pattern and the history. Scan the list again before submitting a PR.

The full entries live in `docs/pitfalls/` and are deliberately not loaded into every session; this index is.

- [PG NOTIFY Payload Size (8KB Limit)](../../docs/pitfalls/pg-notify-payload-size.md): writing or changing a DB trigger that uses `pg_notify()`.
- [Shell Injection via String Interpolation](../../docs/pitfalls/shell-injection.md): building shell commands from variables (`export`, `exec()`, `spawn()` with `shell: true`, template literals).
- [Numeric Parameter Parsing (NaN Propagation)](../../docs/pitfalls/numeric-param-nan.md): parsing any query, path or config value as a number.
- [`accent` Token Used Without Its Foreground Pair (Invisible in Light Mode)](../../docs/pitfalls/accent-token-foreground.md): using `text-accent` or `bg-accent` as a standalone visible colour (text button, dot, rail, badge without `text-accent-foreground`).
- [Drizzle Column Objects in a Correlated `sql` Subquery Render Unqualified](../../docs/pitfalls/drizzle-correlated-subquery.md): writing a correlated subquery inside a Drizzle `` sql`` `` template, e.g. a per-row `COUNT`/`SUM` over outer and inner tables.
- [Missing Events Audit Log on Entity Mutations](../../docs/pitfalls/missing-events-audit-log.md): writing `db.update()`/`db.insert()` on `integrations`, `sessions`, `objects`, `triggers`, `workspaces` or `actors`.
- [GitHub MCP Server Env Key Must Be `GITHUB_PERSONAL_ACCESS_TOKEN`, Not `GITHUB_TOKEN`](../../docs/pitfalls/github-mcp-env-key.md): adding or editing a `github` MCP server entry (`@modelcontextprotocol/server-github`) in a template, seed data or quick-add.
- [New Workspace Package Missing from `apps/dev/Dockerfile` COPY List](../../docs/pitfalls/dockerfile-package-copy.md): adding a package directory under `packages/`.
- [Runtime File Reads Relative to `import.meta.url` Break Under esbuild Bundling](../../docs/pitfalls/import-meta-url-esbuild.md): reading files via `import.meta.url` or `__dirname` in `apps/dev/src/` or another app bundled by `build.mjs`.
- [Agent Sandbox Sessions Can't Run `docker-compose` — Use `pnpm dev:no-docker`](../../docs/pitfalls/sandbox-no-docker.md): an agent session needs a live Postgres + S3 stack and `pnpm dev` fails without Docker.
- [Integration Test `global-setup.ts` Leaks a Connection Pool Per Test File (`sorry, too many clients already`)](../../docs/pitfalls/integration-test-pool-leak.md): creating another DB client (or `createDb()`) in a Vitest `setupFiles` module, especially with `beforeAll`/`afterAll`.
- [Interactive Sessions Dispatched to a Remote Agent-Server Never Received Their First Turn](../../docs/pitfalls/remote-interactive-first-turn.md): a session or job step has both a local and a remote (HTTP-dispatched) implementation, especially anything treated as part of container startup.
- [The Remote Completion Path Skipped Classification and Failover Entirely](../../docs/pitfalls/remote-completion-path.md): adding a step to `handleCompletion()`, or any lifecycle with both local and remote implementations.
- [Verifying Against Stale State — `dist/` Output and Uncommitted Files](../../docs/pitfalls/stale-dist-uncommitted.md): testing `packages/` changes from `apps/`, claiming a pushed branch is green, or verifying while part of the tree is deliberately uncommitted.
- [A "Healthy" Collector Component That Silently Matches Nothing](../../docs/pitfalls/alloy-silent-empty.md): changing an Alloy config or installing on a new host.
- [A Grafana Alert Rule That Imports Cleanly and Then Says Nothing Useful](../../docs/pitfalls/grafana-alert-rules.md): adding or editing `observability/*/alerts/` or any Grafana alert rule written as YAML.
- [A Frontend Observability SDK That Is Tree-Shaken Out of the Production Bundle](../../docs/pitfalls/faro-tree-shaken.md): adding or relying on a `VITE_`-gated SDK, and especially adding a `VITE_` var.
- [A Build Plugin Whose Transitive Dep Outranks the Builder's Node Version](../../docs/pitfalls/vite-plugin-node-engines.md): adding a plugin to `vite.config.ts` or any build config.
- [An MCP Tool Whose Two Response Channels Carry Different Payloads](../../docs/pitfalls/mcp-dual-channel-payload.md): adding or editing a tool in `packages/mcp/src/server.ts` that returns `content` and `structuredContent`, or adding a `heroCard` or similar projection.
- [A Successful Turn Whose "Reply" Is the Model Narrating Tool Calls It Never Made](../../docs/pitfalls/pseudo-tool-call-reply.md): putting model-written text in front of a person with no schema between (chat finalizer, comment, PR description, `result` envelope).
- [An OAuth Scope Requested in Code but Not Declared in the Provider's App Manifest](../../docs/pitfalls/oauth-scope-manifest.md): adding, renaming or removing a provider's `scopes` or `extraAuthParams.user_scope` entry.
- [A Provider Route That Exists in the API but Not for the Provider You Called It With (501)](../../docs/pitfalls/unipile-501-route.md): adding or editing a Unipile v2 call in `providers/linkedin-unipile/unipile-client.ts`, or copying a path from Unipile's reference (prefer the inbox-scoped variant).
- [A Field Written to `workspaces.settings` but Not Modelled in the Strict Settings Schema](../../docs/pitfalls/workspace-settings-strict-schema.md): persisting a new key into `workspaces.settings`, including inside `claude_oauth`, `billing` or `custom_llm`, or from a route that bypasses `PATCH /api/workspaces`.
- [A Non-Token Field on a Record That Some Writer Rebuilds From Scratch](../../docs/pitfalls/blob-field-rebuilt-by-writer.md): adding a field to a record stored as one blob, or writing such a blob from code that only owns one field.
- [Auto-Inject MCP Registered but Never Reaches a Session (Token Resolution Short-Circuit)](../../docs/pitfalls/autoinject-mcp-token-short-circuit.md): adding a provider with `mcp.autoInject: true`, or editing the active-integrations loop in `SessionManager.buildLaunchSpec`.
- [A Re-Entrancy Flag With No Timeout Turns One Hung Await Into a Global Outage](../../docs/pitfalls/reentrancy-flag-no-timeout.md): a worker loop (`setInterval` + busy flag, mutex, serial job runner) awaits DB, HTTP or S3.
- [A Per-Session Lifecycle Signal Driving Something That Is Really Per-Turn](../../docs/pitfalls/per-session-vs-per-turn-signal.md): showing agent progress or presence from `events` rows with `entity_type: 'session'` or from `sessions.status`.
- [A Bare `return` in a Shell Function Under `set -e` Aborts the Whole Script Silently](../../docs/pitfalls/shell-bare-return-set-e.md): adding or editing a function in `docker/agent-base/*.sh` or any `set -e` script with an early exit (`[ … ] || return`) or a trailing `&&` list.
- [A Per-Provider Cleanup That Matches Every Credential of a Multi-Identity Provider](../../docs/pitfalls/per-provider-cleanup-multi-identity.md): cleaning up or syncing `actors.tools.mcpServers` by URL or name for a multi-identity provider (`per-identity` or `per-installation`).

## Adding New Entries

Add the full entry as `docs/pitfalls/<slug>.md` and one line in the list above: `- [Title](../../docs/pitfalls/<slug>.md): when to check it.` Keep it to one short sentence — detail belongs in the full entry. Each full entry must include:

1. **What** — describe the bug and why it is dangerous (silent failure, security risk, data corruption, etc.)
2. **When to check** — the specific trigger that should prompt you to look for this pattern
3. **Fix pattern** — the concrete fix, with a reference to existing code or rules that demonstrate it
4. **History** — which PR introduced and/or fixed the bug, so future developers can find the full context
