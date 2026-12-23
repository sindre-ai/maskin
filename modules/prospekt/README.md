# Prospekt

Source-available, not open source. Everything under this folder is covered by [LICENSE](LICENSE), not by the Apache-2.0 licence that covers the rest of the repository.

Free under the size line: fewer than 10 people and under 10,000,000 DKK yearly revenue for your whole group, and for individuals, schools, charities and research. Larger companies need a written commercial licence. Ask at licensing@maskin.io.

| Folder | What it is |
|--------|------------|
| `api/` | `@prospekt/api`: firm lookups, lookup billing, prospecting usage and the outsider sign-in routes. The host app (`apps/dev`) hands it what it needs once, in `apps/dev/src/lib/prospekt.ts`. |
| `mcp-server/` | `@prospekt/mcp-server`: the company register tool server. Self-contained, own `package.json` and `package-lock.json`, own workflow `.github/workflows/virk-cvr-mcp.yml`. |

## Where Prospekt touches the open-source code

These stay in the Apache-2.0 tree on purpose. They are small, generic and hold no Prospekt logic:

- `apps/dev/src/lib/prospekt.ts`: the one seam that configures the module.
- `apps/dev/src/routes/oauth.ts`: one `mountOutsiderSignin(...)` call and one availability check.
- `apps/dev/src/routes/actors.ts`, `routes/billing.ts`, `app-factory.ts`: one call each.
- `apps/dev/src/services/workspace-bootstrap.ts`: the generic `onlyIfNoMembership` option.
- `packages/db`: the `lookup_calls` and `lookup_free_uses` tables and migration 0202 (a migration cannot move).
- `packages/shared`, `packages/auth` (the off switch), `packages/mcp` (tool registration), `packages/email`, `apps/web` and `apps/apple` (sign-up, connect and billing pages), `docs/`.
- Tests stay in `apps/dev/src/__tests__` because the mock database and the per-file test database live there.
