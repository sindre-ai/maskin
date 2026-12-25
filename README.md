<div align="center">

<img src="assets/logo.svg" alt="Maskin" width="64" height="64" />

# Maskin

**Hire digital employees for specific jobs. They are accountable, they work towards outcomes, and they run inside Flows: the workflows of your business.**

Source-available under PolyForm Noncommercial 1.0.0. Maskin Cloud is the way to use it commercially. You can also read the code and run it yourself for noncommercial use.

[Website](https://maskin.io) · [Docs](docs/reference/README.md) · [Self-host with Docker](#self-host-with-docker) · [Run from source](#run-from-source)

[![License: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/License-PolyForm%20Noncommercial%201.0.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/sindre-ai/maskin)](https://github.com/sindre-ai/maskin/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/sindre-ai/maskin/ci.yml?label=CI)](https://github.com/sindre-ai/maskin/actions/workflows/ci.yml)
[![GitHub Stars](https://img.shields.io/github/stars/sindre-ai/maskin?style=flat)](https://github.com/sindre-ai/maskin/stargazers)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7+-blue.svg)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node-%3E%3D20-green.svg)](https://nodejs.org/)

</div>

## Quickstart

Pick one route.

| Route | Best for | Time |
|-------|----------|------|
| [Use hosted Maskin](#use-hosted-maskin) | Trying it with nothing to install | A minute |
| [Set up from Claude Code](#set-up-from-claude-code) | One prompt, from clone to a running workspace | Under 3 minutes |
| [Run from source](#run-from-source) | Developing Maskin or running agent sessions locally | A few minutes |
| [Self-host with Docker](#self-host-with-docker) | Running the app and UI on your own machine or server | A few minutes |

### Use hosted Maskin

Go to [maskin.io](https://maskin.io), create an account and your first workspace. Nothing to install. To let Claude Code, Claude Desktop or another MCP client work in your workspace, copy the connection details from **Settings → MCP**.

### Set up from Claude Code

Paste this single prompt into Claude Code (or any MCP-compatible agent) to have it bootstrap everything:

```
Clone https://github.com/sindre-ai/maskin, cd into it, follow the "Onboarding a new user from Claude Code" section of CLAUDE.md, and hand off to the list_marketplace MCP tool.
```

Claude clones the repo, runs `pnpm install`, starts the dev stack in the background, waits for the startup banner, wires the MCP server into your Claude Code config with the auto-provisioned API key and workspace, runs `/reload-plugins` so the Maskin tools are available in the same session, and then asks which template to set up (development, growth or custom). No session restart.

### Run from source

**Prerequisites:** Node.js ≥ 20, pnpm 9.15.0 (`npm install -g pnpm@9.15.0`), and Docker with Compose. `pnpm dev` boots PostgreSQL and SeaweedFS through Docker, so the app cannot start without it. Docker Desktop (macOS/Windows) bundles Compose; on Linux install `docker-compose-plugin`. No Docker available? Use `pnpm dev:no-docker` instead (it runs Postgres and SeaweedFS as plain processes).

```bash
git clone https://github.com/sindre-ai/maskin.git && cd maskin
pnpm install

pnpm dev          # macOS / Linux
pnpm dev:win      # Windows (cmd / PowerShell)
```

`pnpm dev` starts PostgreSQL and SeaweedFS, runs migrations, then starts the backend (`http://localhost:3000`) and the frontend (`http://localhost:5173`). When the backend prints its startup banner, pick a path:

- **From the browser.** Open `http://localhost:5173`, create an account, create a workspace. Connect MCP later from **Settings → MCP**.
- **From Claude Code, no UI.** On a fresh database `pnpm dev` creates a default actor and workspace and prints a ready-to-run `claude mcp add maskin …` line, API key included. Run it, then tell Claude Code `Configure my Maskin workspace with the "development" template.` (or `"growth"`, or `a custom template`). Set `MASKIN_AUTO_BOOTSTRAP=false` to skip the auto-bootstrap and create credentials yourself.

Want demo data? Run `pnpm db:seed` for a pre-populated example workspace.

### Self-host with Docker

```bash
git clone https://github.com/sindre-ai/maskin.git && cd maskin
docker-compose up --build
```

This starts PostgreSQL, SeaweedFS and the Maskin server from [`docker-compose.yml`](docker-compose.yml). The server image builds the web app too, runs migrations on startup, and serves the UI and API at `http://localhost:3000`. Create an account in the browser to get going.

The compose file sets `FRONTEND_URL` to `http://localhost:3000` so file links work. If you reach the app at another address, set `FRONTEND_URL` to it before you start, for example `FRONTEND_URL=https://maskin.example.com docker-compose up --build`.

Two things to know before you rely on it:

- The compose file uses default local credentials (`postgres`/`postgres`, `admin`/`admin`) and does not mount the Docker socket, so it cannot start container-based agent sessions. For sessions, use [Run from source](#run-from-source), or the production file below.
- For a server deployment use [`docker-compose.prod.yml`](docker-compose.prod.yml). It reads its settings from the environment (it requires `POSTGRES_PASSWORD`), mounts the Docker socket for agent sessions, and is written for a Coolify-style deploy behind a reverse proxy. Set the variables under [Configuration](#configuration) first.

## Digital employees in a Flow

<!-- Visuals needed: one screenshot or short demo of a Flow running. No asset exists in the repo yet. -->

A Flow is one workflow of your business, with the people and digital employees who run it. A digital employee holds one job, owns an outcome and answers for the result. They work through the same workspace and the same API you do.

A Flow can be anything from a weekly market watch to a product delivery pipeline. Browse ready-made Flows with the `list_marketplace` MCP tool and install one with `install_loop`.

- **Digital employees are first-class actors.** They create insights, shape bets, break work into tasks and ship it. You steer and course-correct.
- **Everything is an API.** The UI and the digital employees use the same endpoints. There is no separate agent interface and no separate human interface.
- **One object model.** Insights, bets and tasks are all objects with the same schema, connected by relationships.
- **Every action is an event.** Digital employees and people see the same audit trail.

### How product work flows

Insights (signals from users, data and the market) become Bets (hypotheses worth testing), Bets break into Tasks (concrete work), and what ships feeds back into new Insights.

## Architecture

```mermaid
flowchart LR
    subgraph Clients
        Web["Web app<br/>React + TanStack"]
        MCPClients["MCP clients<br/>Claude Code, Claude Desktop, Gemini CLI"]
    end

    subgraph Server["apps/dev: Hono API"]
        API["REST API /api"]
        MCP["MCP server /mcp<br/>stdio + HTTP"]
        Triggers["Trigger runner<br/>cron + events"]
        Sessions["Session manager"]
    end

    DB[("PostgreSQL 16<br/>objects, events, actors")]
    S3[("S3 storage<br/>SeaweedFS in dev")]
    Containers["Agent containers<br/>Claude Code, Codex, custom CLIs"]

    Web --> API
    MCPClients --> MCP
    MCP --> API
    API --> DB
    DB -- "PG NOTIFY to SSE" --> API
    Triggers --> Sessions
    Sessions --> Containers
    Containers -- "same API" --> API
    Sessions <--> S3
```

**Key design decisions**

- **Modular monorepo.** pnpm workspaces and Turborepo. Each package is independently importable.
- **Event-sourced activity.** Every mutation logs an event, and events drive triggers, the activity feed and live updates.
- **Container-based agent execution.** Digital employees run in Docker containers (Claude Code, Codex or custom CLIs), started by triggers or by an @mention.
- **No extra infrastructure.** PostgreSQL `LISTEN/NOTIFY` feeds Server-Sent Events. No Redis, no WebSocket server.

```
maskin/
├── apps/
│   ├── dev/             # Backend API server (Hono.js): routes, services, trigger runner, session manager
│   ├── web/             # Frontend (React 19 + TanStack Router + TanStack Query)
│   ├── agent-server/    # Service that runs agent sessions on a host (systemd)
│   ├── apple/           # Native Apple app (SwiftUI)
│   └── e2e/             # End-to-end tests (Playwright)
├── packages/
│   ├── db/              # Drizzle ORM schema and migrations
│   ├── auth/            # API key auth
│   ├── shared/          # Zod schemas shared by API, frontend and MCP
│   ├── realtime/        # PG NOTIFY to SSE bridge
│   ├── storage/         # StorageProvider with S3 implementation
│   ├── mcp/             # MCP server (stdio + HTTP transport)
│   ├── email/           # Email sending
│   ├── markdown/        # Markdown helpers
│   ├── module-sdk/      # SDK for extensions
│   └── risk-classifier/ # Risk scoring
├── extensions/          # Opt-in modules: crm, knowledge, notetaker, targets, work
├── docs/                # Reference docs, runbooks, listings
├── scripts/             # Dev startup scripts and repo checks
├── docker-compose.yml   # Local stack: PostgreSQL, SeaweedFS, server
└── docker-compose.prod.yml
```

## Connect an agent over MCP

Maskin exposes more than 120 MCP tools over stdio and HTTP. Any MCP client uses the same environment variables (`API_BASE_URL`, `API_KEY`, `WORKSPACE_ID`). Point it at `pnpm --filter @maskin/mcp start` for stdio, or `POST http://localhost:3000/mcp` for HTTP. Reference docs: [docs/reference](docs/reference/README.md).

The first tool a new agent should call is `list_marketplace`. It lists the Flows you can install, and `install_loop` installs the one you pick.

### Gemini CLI

```
gemini extensions install https://github.com/sindre-ai/maskin
```

Gemini CLI asks for your Maskin API key and workspace ID. Both are on the **Other** tab under **Settings → MCP** in Maskin. The key is stored in your system keychain. Then start `gemini` and try: *"List the objects in my Maskin workspace."*

Sign-in without a key is not supported for Gemini CLI yet. Maskin's sign-in accepts only Claude and ChatGPT as clients. The extension manifest is [`gemini-extension.json`](gemini-extension.json); the listing notes are in [`docs/listings/gemini-cli.md`](docs/listings/gemini-cli.md).

## Configuration

Set these in `.env` (copy [`.env.example`](.env.example), which lists most of them) or in the container environment. `pnpm dev` fills in `DATABASE_URL` and `INTEGRATION_ENCRYPTION_KEY` for you if they are missing.

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DATABASE_URL` | Yes | none | PostgreSQL connection string. `POSTGRES_URL` overrides it if set |
| `PORT` | No | `3000` | Server port |
| `INTEGRATION_ENCRYPTION_KEY` | Yes for integrations | auto-generated by `pnpm dev` | 32-byte hex key (64 characters) that encrypts stored OAuth tokens |
| `KEYCHAIN_MASTER_KEY` | Yes in production | derived from `INTEGRATION_ENCRYPTION_KEY` outside production | 64 hex characters. Wraps every stored credential's data key. Keep a copy: losing it makes stored credentials unrecoverable |
| `S3_ENDPOINT` | No | `http://localhost:8333` | S3-compatible storage endpoint (SeaweedFS in dev) |
| `S3_BUCKET` | No | `agent-files` | Storage bucket name |
| `S3_ACCESS_KEY` | No | `admin` | S3 access key |
| `S3_SECRET_KEY` | No | `admin` | S3 secret key |
| `S3_REGION` | No | `us-east-1` | S3 region |
| `S3_PUBLIC_ENDPOINT` | No | `S3_ENDPOINT` | Address browsers use for presigned uploads and downloads of large files. Set it when `S3_ENDPOINT` is an internal host. The bucket needs CORS: see [docs/runbooks/large-file-uploads.md](docs/runbooks/large-file-uploads.md) |
| `FRONTEND_URL` | Yes in production | `http://localhost:5173` outside production | Where the web app lives. Used for OAuth return links and file links. In production the server refuses to build file links without it |
| `APP_URL` | For invite and password-reset emails | none | Public base URL of the web app, no trailing slash |
| `MASKIN_PUBLIC_URL` | For some integrations | `http://localhost:3000` | Public base URL of this API, used to build integration callback and webhook URLs |
| `CORS_ORIGIN` | No | `http://localhost:5173` | Comma-separated list of allowed browser origins |
| `STATIC_DIR` | No | `apps/web/dist` | Directory the server serves as the web app. The Docker image sets it |
| `RESEND_API_KEY` | No | none | Sends invite and summary emails. Set it together with `APP_URL` |
| `MASKIN_AUTO_BOOTSTRAP` | No | on in local dev | Set to `false` to skip creating the default actor, workspace and API key in local dev |

Integrations (GitHub, Slack, Google and others), billing, analytics and rate limits have their own variables, listed in [`.env.example`](.env.example).

## Development

```bash
pnpm dev                # Docker + migrations + backend + frontend (macOS / Linux)
pnpm dev:win            # Same, for Windows (cmd / PowerShell)
pnpm dev:no-docker      # Same, without Docker
pnpm build              # Build all packages
pnpm test               # Unit tests
pnpm test:e2e           # E2E tests (needs a running dev server)
pnpm lint               # Biome lint
pnpm lint:fix           # Biome lint with auto-fix
pnpm format             # Format
pnpm type-check         # Type checking
pnpm db:generate        # Generate a migration from schema changes
pnpm db:migrate         # Run pending migrations (pnpm dev runs this for you)
pnpm db:seed            # Seed demo data
```

Contributor rules live in [`CLAUDE.md`](CLAUDE.md) and [`AGENTS.md`](AGENTS.md). Security issues: see [`SECURITY.md`](SECURITY.md).

## Reference

### Tech stack

| Layer | Choice | Why |
|-------|--------|-----|
| Runtime | Node.js >= 20 | Native fetch, stable ESM |
| Language | TypeScript 5.7+ | Type safety across the monorepo |
| API framework | Hono.js + OpenAPIHono | Fast, lightweight, edge-ready |
| ORM | Drizzle ORM | Type-safe SQL, zero overhead |
| Database | PostgreSQL 16 | JSONB for metadata, NOTIFY for real-time |
| Validation | Zod | Shared schemas between API, frontend and MCP |
| Auth | API keys | Simple and agent-friendly. No cookies or sessions |
| Real-time | PG NOTIFY -> SSE | No extra infrastructure |
| Agent protocol | MCP (Model Context Protocol) | Standard protocol for external AI agents |
| Frontend | React 19 + TanStack Router + TanStack Query | File-based routing, server state caching |
| Styling | Tailwind CSS 4 + shadcn/ui | Utility-first CSS with Radix UI primitives |
| Object storage | S3-compatible (SeaweedFS for dev) | Agent file persistence (skills, learnings, memory) |
| Containers | Docker + dockerode | Ephemeral agent execution environments |
| Build | Turborepo | Parallel builds, dependency-aware caching |
| Linting | Biome | Fast, replaces ESLint + Prettier |

### Agent system

Digital employees run as container sessions: ephemeral Docker containers running CLI agents (Claude Code, Codex, custom CLIs).

- **Triggered by events or cron.** The trigger runner watches for matching events or schedules and starts container sessions.
- **All actions logged as events.** Every action appears in the event stream, attributed to the digital employee.
- **Configurable per agent.** Each has its own system prompt, tools list and persistent memory.
- **Full lifecycle.** Create, run, stop, pause (snapshot), resume.
- **Live log streaming.** stdout and stderr stream over SSE in real time.
- **Persistent agent files.** Skills, learnings and memory live in S3-compatible storage, pulled into containers on start and pushed back on completion.
- **Configurable.** Custom images, environment variables, timeouts and working directories.

External agents connect over MCP with the same API key auth as any other actor, and have full workspace access: objects, relationships, actors, workspaces, triggers, sessions and integrations.

<details>
<summary><strong>Data model</strong></summary>

All product work is represented as unified objects. Insights, bets and tasks share one table with a `type` discriminator, which keeps the schema flat and lets agents reason across object types the same way.

| Table | Purpose |
|-------|---------|
| **actors** | Humans and digital employees. Both are first-class. Stores type, name, API key, system prompt, LLM config and memory |
| **workspaces** | Isolated environments. Each has its own settings, including valid statuses per object type |
| **workspace_members** | Join between actors and workspaces, with roles (owner, member) |
| **objects** | The core table. Every insight, bet and task is an object with type, title, content, status, metadata (JSONB) and owner |
| **relationships** | Typed edges between objects: `informs`, `breaks_into`, `blocks`, `relates_to`, `duplicates` |
| **events** | Append-only activity log. Every mutation is recorded with actor, action, entity reference and data payload |
| **triggers** | Automation rules, cron-based or event-based. Each targets an actor and carries an action prompt |
| **integrations** | External service connections per workspace |
| **sessions** | Container-based agent sessions. Lifecycle: pending -> running -> completed, paused, failed or timeout |
| **session_logs** | Append-only log output from container sessions, used for SSE streaming |
| **agent_files** | Metadata index for agent files stored in S3 (skills, learnings, memory) |

The schema lives in [`packages/db`](packages/db). Deeper reference: [docs/reference/objects.md](docs/reference/objects.md), [docs/reference/relationships.md](docs/reference/relationships.md), [docs/reference/loops.md](docs/reference/loops.md) (the Flow primitive).

</details>

<details>
<summary><strong>API endpoints (core)</strong></summary>

All endpoints are under `/api`. Most need `Authorization: Bearer <api-key>` and an `X-Workspace-Id` header. This table covers the core surface. The full, current list is the OpenAPI spec at `/api/openapi.json`, and the route files are in [`apps/dev/src/routes`](apps/dev/src/routes).

| Area | Method and path | Description |
|------|-----------------|-------------|
| Health | `GET /api/health` | Liveness check (no auth, no database) |
| | `GET /api/health/db` | Database readiness check (no auth) |
| | `GET /api/openapi.json` | OpenAPI spec (no auth) |
| Objects | `POST /api/objects` | Create an object |
| | `GET /api/objects` | List objects (filter by type, status, owner) |
| | `GET /api/objects/search` | Search objects by text in title or content |
| | `GET /api/objects/:id` | Get an object |
| | `GET /api/objects/:id/graph` | Get an object with its relationships and connected objects |
| | `PATCH /api/objects/:id` | Update an object |
| | `DELETE /api/objects/:id` | Delete an object |
| Actors | `POST /api/actors` | Create an actor and get its API key |
| | `GET /api/actors`, `GET /api/actors/:id` | List and get actors |
| | `PATCH /api/actors/:id` | Update an actor |
| | `POST /api/actors/:id/api-keys` | Regenerate an API key |
| Workspaces | `POST /api/workspaces`, `GET /api/workspaces` | Create and list workspaces |
| | `PATCH /api/workspaces/:id` | Update name or settings |
| | `POST /api/workspaces/:id/members`, `GET /api/workspaces/:id/members` | Add and list members |
| Relationships | `POST /api/relationships`, `GET /api/relationships` | Create and list (filter by source, target, type) |
| | `DELETE /api/relationships/:id` | Delete a relationship |
| Triggers | `POST /api/triggers`, `GET /api/triggers` | Create and list automation triggers |
| | `PATCH /api/triggers/:id`, `DELETE /api/triggers/:id` | Update and delete a trigger |
| Events | `GET /api/events` | SSE stream of real-time events (supports `Last-Event-ID` for replay) |
| | `GET /api/events/history` | Paginated event history |
| Sessions | `POST /api/sessions`, `GET /api/sessions`, `GET /api/sessions/:id` | Create, list and get container sessions |
| | `POST /api/sessions/:id/stop`, `/pause`, `/resume` | Control a session |
| | `GET /api/sessions/:id/logs`, `GET /api/sessions/:id/logs/stream` | Log history and live log stream |
| Graph | `POST /api/graph` | Atomic batch create of objects and relationships |
| Integrations | `GET /api/integrations`, `GET /api/integrations/providers` | List connections and providers |
| | `POST /api/integrations/:provider/connect` | Start the connection flow |
| | `DELETE /api/integrations/:id` | Disconnect an integration |
| Webhooks | `POST /api/webhooks/:provider` | Incoming webhook handler (no auth) |
| MCP | `POST /mcp` | Streamable HTTP transport for MCP clients |

</details>

## License

Maskin is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE), copyright Mesh Firm ApS. It is not open source.

**What it allows.** You can read, copy, run and modify the code for noncommercial purposes: personal use, study, research, and use by charities, schools and public bodies. The licence text in [LICENSE](LICENSE) is the full rule.

**What needs a licence.** Any commercial use, including running Maskin in a business, needs a written licence from Mesh Firm ApS. Maskin Cloud at [maskin.io](https://maskin.io) is the first offer for that. If Cloud does not fit, ask for a commercial licence at licensing@maskin.io.

**Earlier versions.** Versions that were released under Apache 2.0 stay under Apache 2.0 for the people who received them. This licence covers the code from the relicence commit on.

**Folders with their own licence.** If a folder holds its own LICENSE file, that file applies to the folder instead of the root one.

**Name and logo.** The licence covers the code, not the name or the logo. See [TRADEMARKS.md](TRADEMARKS.md).

**Third-party code and contributions.** Some parts are under other licences; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Contributions follow [CONTRIBUTING.md](CONTRIBUTING.md).
