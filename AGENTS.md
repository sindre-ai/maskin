# AGENTS.md

Guidance for every coding agent in this repository. Codex reads this file directly; Claude Code imports it from `CLAUDE.md`, so shared guidance goes here and only here.

It loads into every session, so keep it short: add only what an agent cannot read from the code and needs in most tasks. Put area-specific guidance in a path-scoped file under `.claude/rules/`.

## Setting up this repo
If the user asks how to start, run or set up this repo, follow `.claude/skills/onboard/SKILL.md`. In Codex, run the banner's command with `codex mcp add` (`--env KEY=value` for each `-e`), then start a new session instead of `/reload-plugins`.

## Read before you work on an area
Claude Code loads most of these rules by itself; other agents must open them. Read the matching file before planning, not just before editing.

| When you work on | Read |
|---|---|
| `apps/web` | `apps/web/CLAUDE.md`, `.claude/rules/frontend.md` |
| `apps/apple` | `apps/apple/CLAUDE.md` |
| Any user-visible change | `.claude/rules/web-ios-parity.md` |
| Integrations, webhooks, providers, provider MCP servers | `.claude/rules/integrations.md`, `.claude/rules/integrations-mcp.md`, `.claude/rules/live-verification.md` |
| Tests | `.claude/rules/testing.md` |
| Schema, migrations, DB writes, or UI that needs proof it works | `.claude/rules/verification.md` |
| A `.sql` file from `pnpm db:generate` | `packages/db/MIGRATIONS.md` |
| HTTP params, env vars, DB triggers, shell commands | `.claude/rules/input-validation.md` |
| Feature flags | `.claude/rules/feature-flags.md` |
| New files or build config | `.claude/rules/structural-verification.md` |
| Before submitting code | `.claude/rules/known-pitfalls.md` |
| Committing, merging | `.claude/rules/pre-commit.md`, `.claude/rules/pr-merge.md` |

Also: `docs/reference/README.md` for Maskin's primitives (read the matching page before trusting model memory), `docs/runbooks/` for agent-base image rollback and GitHub write-path failures, and `apps/agent-server/observability/README.md` or `observability/coolify-host/README.md` for host observability (both configs read every deployment-specific value from the environment; keep it that way).

## Architecture
- Turborepo + pnpm monorepo: `apps/` (deployable services), `packages/` (shared libs). Node ≥ 20, pnpm 9.15.0
- Backend `apps/dev`: Hono + OpenAPIHono + Drizzle + PostgreSQL, port 3000. Routes in `apps/dev/src/routes/`; the spec is at `GET /api/openapi.json`
- Frontend `apps/web`: Vite + React 19 + TanStack Router/Query + Tailwind 4, port 5173, proxies `/api`
- Real-time: PG NOTIFY → SSE bridge (`packages/realtime`)
- Agent sessions run in containers (`apps/dev/src/services/session-manager.ts`); agent files live in S3 (SeaweedFS in dev)
- Core tables: `objects` (insight/bet/task), `relationships`, `actors` (humans and agents alike), `events` (audit log and real-time feed)
- Auth: `ank_` API keys as Bearer token. Workspace-scoped routes take `X-Workspace-Id`, and `authMiddleware` checks membership from it
- **Reviewer pitfall — do not flag missing `isWorkspaceMember` on header-scoped routes.** `authMiddleware` already returns 404 before the handler runs. Only flag a missing check when the workspace is derived from the resource ID (e.g. `GET /objects/:id`)
- Grafana Faro and Sentry run **in parallel** in `apps/web`; do not assume Sentry is retired. A `VITE_` var missing from `apps/dev/Dockerfile`'s ARG/ENV list silently drops that SDK from the production bundle

## Commands
- `pnpm dev` (`pnpm dev:win` on Windows) — Docker (postgres + seaweedfs, must be running), migrations, all services
- `pnpm build` · `pnpm type-check` · `pnpm lint` · `pnpm lint:fix`
- `pnpm --filter=@maskin/web build` — filter goes BEFORE `build`
- `pnpm test -- --run` — unit tests; `cd apps/dev && pnpm vitest run src/__tests__/auth.test.ts` for one file
- `pnpm test:integration -- --run` (needs `DATABASE_URL`) · `pnpm test:e2e` (needs running dev server)
- `pnpm db:generate` · `pnpm db:migrate` · `pnpm db:seed`

## Code Conventions
- Biome (not ESLint/Prettier): tabs, single quotes, semicolons as-needed, 100 chars
- Validate all external input with Zod schemas in `packages/shared/src/schemas/`
- Drizzle for all DB access
- Route files export a Hono app, mounted in `apps/dev/src/index.ts`
- Every mutation logs an event; all write endpoints accept `Idempotency-Key`
- PG NOTIFY payloads stay under 8KB — truncate large fields in DB triggers
- **Lists are alphabetical by default**: every list, dropdown, picker and filter option list sorts A→Z by its visible label (locale-aware, case-insensitive, numeric-aware) — never by `createdAt`/`updatedAt` or API order unless the user picks that order or the order is inherent to the data (statuses, timelines, chat/log feeds, wizard steps). Sort a copy with a stable tiebreaker, once in the shared hook/helper that feeds the list
- **Web and iOS stay aligned**: a user-visible change to one is made in the other in the same PR (`.claude/rules/web-ios-parity.md`)
- **Responsive**: every UI surface works at 375px, 768px and 1024px (`apps/web/CLAUDE.md`)
- **Env vars** used at runtime must be listed in `turbo.json` `globalPassThroughEnv`, or they are silently unavailable. Document them in `.env.example`; `docker-compose*.yml` passes variables through explicit `environment:` blocks, so add them there for deployments
- **Feature flags** gate per-actor behaviour, never shared state, and are deleted rather than promoted (`.claude/rules/feature-flags.md`)

## Principles
Simple and intuitive · blazingly fast · everything is an API · live feedback on everything · agents-first · idempotent writes · structured logging from day one
