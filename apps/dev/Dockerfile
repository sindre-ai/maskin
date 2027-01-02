# syntax=docker/dockerfile:1
FROM node:20-alpine
# ffmpeg (with ffprobe) extracts the audio track the transcribe_file MCP tool
# sends to the speech model: services/file-transcription.ts shells out to both.
RUN apk add --no-cache ffmpeg && ffmpeg -version | head -1 && ffprobe -version | head -1
RUN corepack enable

WORKDIR /app
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.json turbo.json ./
COPY packages/db/package.json packages/db/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/auth/package.json packages/auth/package.json
COPY packages/realtime/package.json packages/realtime/package.json
COPY packages/storage/package.json packages/storage/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY packages/module-sdk/package.json packages/module-sdk/package.json
COPY packages/risk-classifier/package.json packages/risk-classifier/package.json
COPY packages/markdown/package.json packages/markdown/package.json
COPY packages/email/package.json packages/email/package.json
COPY extensions/crm/package.json extensions/crm/package.json
COPY extensions/knowledge/package.json extensions/knowledge/package.json
COPY extensions/notetaker/package.json extensions/notetaker/package.json
COPY extensions/targets/package.json extensions/targets/package.json
COPY extensions/work/package.json extensions/work/package.json
COPY modules/mandat/api/package.json modules/mandat/api/package.json
COPY modules/mandat/ui/package.json modules/mandat/ui/package.json
COPY apps/dev/package.json apps/dev/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/e2e/package.json apps/e2e/package.json

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
# Cache mount persists pnpm's content-addressable store across builds on the
# same host, independent of whether the layer above hit Docker's own cache —
# avoids re-downloading unchanged deps whenever the lockfile changes.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
	pnpm config set store-dir /pnpm/store && \
	pnpm install --frozen-lockfile

# Each target's COPY+RUN pair is kept adjacent (instead of batching all COPYs
# up front) so an apps/dev-only or apps/web-only change doesn't force Docker
# to treat earlier, unrelated targets as invalidated. Building via `turbo run`
# (not `pnpm --filter=X build`, which calls each package's script directly and
# bypasses turbo entirely) is what breaks the cascade for cases Docker's own
# layer chain can't avoid (e.g. an apps/dev change forcing the apps/web layer
# to "execute"): turbo checks its persisted per-package task hashes against
# the --mount=type=cache turbo dir and replays cached output in seconds
# instead of re-running an unaffected build.
COPY packages/ packages/
COPY extensions/ extensions/
COPY modules/mandat/api/ modules/mandat/api/
COPY modules/mandat/ui/ modules/mandat/ui/
RUN --mount=type=cache,id=turbo,target=/app/.turbo \
	NODE_OPTIONS=--max-old-space-size=1536 pnpm exec turbo run build --filter='./packages/*'

COPY apps/dev/ apps/dev/
RUN --mount=type=cache,id=turbo,target=/app/.turbo \
	NODE_OPTIONS=--max-old-space-size=1536 pnpm exec turbo run build --filter=@maskin/dev

# Vite reads `import.meta.env.VITE_*` from `process.env` at build time, but a
# Docker ARG alone is not exposed to the shell environment of a RUN command —
# it's only substitutable via `$VAR`. Promote to ENV so the @maskin/web build
# actually bakes the values into the SPA bundle. Empty defaults keep local
# `docker build` (without --build-arg) working.
ARG VITE_POSTHOG_KEY=""
ARG VITE_POSTHOG_HOST=""
ENV VITE_POSTHOG_KEY=$VITE_POSTHOG_KEY
ENV VITE_POSTHOG_HOST=$VITE_POSTHOG_HOST
# Second hostname that reaches this server without the Cloudflare Worker (for example
# https://api.maskin.io). When set, the SPA sends API calls and loads /assets and /fonts from it.
# Empty keeps everything on the page's own host. Public by design, it ships in the bundle.
ARG VITE_API_ORIGIN=""
ENV VITE_API_ORIGIN=$VITE_API_ORIGIN
# Grafana Faro. VITE_FARO_URL carries the app key and is public by design (it
# ships in the bundle, like a Sentry DSN). VITE_MASKIN_COMMIT_SHA becomes the
# app version, which is what distinguishes one release from another in Grafana.
# It is supplied by docker-compose.prod.yml from Coolify's SOURCE_COMMIT; left
# empty the bundle reports version "unknown". (What ties a stack trace to its
# uploaded source map is a different thing entirely — the bundle id the rollup
# plugin stamps under a global keyed by appName. See apps/web/vite.config.ts.)
ARG VITE_FARO_URL=""
ARG VITE_FARO_APP_KEY=""
ARG VITE_MASKIN_COMMIT_SHA=""
# Coolify's Dockerfile build pack passes SOURCE_COMMIT itself, so no variable has
# to be set by hand: an explicit VITE_MASKIN_COMMIT_SHA still wins, otherwise the
# commit Coolify is building is used.
ARG SOURCE_COMMIT=""
ENV VITE_FARO_URL=$VITE_FARO_URL
ENV VITE_FARO_APP_KEY=$VITE_FARO_APP_KEY
ENV VITE_MASKIN_COMMIT_SHA=${VITE_MASKIN_COMMIT_SHA:-$SOURCE_COMMIT}
# Source-map upload. FARO_API_KEY is a real secret (Grafana Cloud access policy
# token with sourcemaps:write) and is build-time only — it is never VITE_-
# prefixed, so it cannot reach the bundle. When any of these four is unset the
# vite config skips the uploader *and* emits no .map files at all, so an
# unconfigured build never leaves readable maps in the statically-served dist/.
ARG FARO_SOURCEMAP_ENDPOINT=""
ARG FARO_APP_ID=""
ARG FARO_STACK_ID=""
ARG FARO_API_KEY=""
# These four are NOT promoted to ENV, unlike the VITE_ ones above: an ENV
# persists into the final image and into `docker history`, and FARO_API_KEY is
# a secret. They are injected onto the build RUN line below instead, so they
# exist only for the duration of that command. (The ARG values are still
# visible in `docker history` on the build host — if that matters, switch to
# `RUN --mount=type=secret`.)
# NOTE: VITE_SENTRY_DSN is deliberately absent here — see the PR description.
# The Sentry SPA build has never received a DSN at image build time, so the
# frontend half of Sentry has been inert in production. Fixing that is a
# separate change; it is called out so the Faro comparison is not read as
# Faro-vs-Sentry when Sentry was never reporting from the browser.

COPY apps/web/ apps/web/
RUN --mount=type=cache,id=turbo,target=/app/.turbo \
	FARO_SOURCEMAP_ENDPOINT=$FARO_SOURCEMAP_ENDPOINT \
	FARO_APP_ID=$FARO_APP_ID \
	FARO_STACK_ID=$FARO_STACK_ID \
	FARO_API_KEY=$FARO_API_KEY \
	NODE_OPTIONS=--max-old-space-size=1536 pnpm exec turbo run build --filter=@maskin/web

COPY docker/agent-base/ docker/agent-base/

ENV NODE_ENV=production
ENV STATIC_DIR=/app/apps/web/dist
# The commit this image was built from. The server puts it in the X-Maskin-Commit header of every
# answer and in /api/ready, so the deploy probe can tell the old copy from the new one. Coolify
# passes SOURCE_COMMIT as a build arg (declared above); empty reports as "unknown".
ENV MASKIN_COMMIT_SHA=${SOURCE_COMMIT}
EXPOSE 3000
# Coolify's rolling update (Dockerfile build pack) keeps the old container
# serving until this reports healthy. The container starts the migration before
# the server listens, so /api/health does not answer until migrate and
# boot are done (the marketplace sync runs after the port is open). Coolify's start period is a fixed sleep, so it is kept short
# (20s) and the wait is made up by retries: 20s + 28 checks x 10s is about 300s,
# and the deploy goes live on the first passing check. A slow migration (0179,
# the Driver removal, took about 2 minutes or more) fits inside that. Keep these
# numbers in step with the health check settings of the app in Coolify.
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=28 \
	CMD node -e "fetch('http://localhost:3000/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
# `exec` so node replaces sh as PID 1 and receives SIGTERM directly; otherwise
# the graceful shutdown in apps/dev/src/index.ts never runs and docker SIGKILLs
# after the stop timeout.
CMD ["sh", "-c", "node packages/db/dist/migrate.js && exec node apps/dev/dist/index.js"]
