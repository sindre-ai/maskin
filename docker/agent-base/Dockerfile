# CI: trigger automated build and deploy

# GitHub's official MCP server, pinned by tag AND digest. Bump both together,
# deliberately. The tag is a multi-arch index; the build is amd64 only
# (agent-base-docker.yml), so buildx resolves the linux/amd64 variant.
FROM ghcr.io/github/github-mcp-server:v1.13.0@sha256:15b28878c7d46edf07e16c373e48144fbeb2c5cc464e723f252677fd82a91f5f AS github-mcp

FROM node:22-slim

# System tools. fontconfig + DejaVu + Liberation give headless Chromium glyphs
# to paint when it rasterises inside the session sandbox (qa-deck.sh); without
# them text renders blank. Add fonts-noto-color-emoji only if emoji are needed.
# ffmpeg (with ffprobe) is for the Video Producer cut/subtitle/end-card
# pipeline; it comes from the Debian repo, so the version follows the
# node:22-slim base image.
# python3 runs repo scripts that sessions cannot install for themselves, for
# example the SEO Builder markdown generator in vaerksted-ai/maskin.io
# (scripts_gen_md.py). python3-pil (Pillow) and python3-cairosvg let content
# agents rasterise slides, thumbnails and quote cards in the brand fonts below.
# Same Debian-repo versioning, no pip.
RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl jq ca-certificates openssh-client gettext-base ffmpeg python3 \
    python3-pil python3-cairosvg \
    fontconfig fonts-dejavu-core fonts-liberation \
    && rm -rf /var/lib/apt/lists/* \
    && ffmpeg -version | head -1 && ffprobe -version | head -1 \
    && python3 --version

# Brand fonts (Open Font License) for Pillow and cairosvg: Geist, Instrument
# Serif and Schibsted Grotesk. Fetched from google/fonts at a pinned commit and
# checked against each sha256, so a changed upstream file fails the build.
# URL-encode the square brackets in the variable font names. Each curl retries,
# because raw.githubusercontent.com rate-limits (HTTP error, curl exit 22) when
# many CI builds fetch at once.
ARG GOOGLE_FONTS_REF=99c71a05dd6b9e1224bd42d3ecef52ad91f72f65
ARG GEIST_SHA256=73894e0448cae90a92b6c2f8732b7bb9acb7b94c418bff559dad4a18e1de9659
ARG INSTRUMENT_SERIF_REGULAR_SHA256=498efd461f6ddfcb7a111bf9a565709d2085d48201d501ead960d93e84ffbb88
ARG INSTRUMENT_SERIF_ITALIC_SHA256=08939b8bdf534afec24ae0ef5e03f948940cd9a8fe08e7fecbad040e62327385
ARG SCHIBSTED_GROTESK_SHA256=6ceeadf6be8e1fd7687011c7fa38ed0edd1abe967a0b73d97caec183552e823d
RUN mkdir -p /usr/share/fonts/truetype/maskin \
    && curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors -o "/usr/share/fonts/truetype/maskin/Geist[wght].ttf" \
       "https://raw.githubusercontent.com/google/fonts/${GOOGLE_FONTS_REF}/ofl/geist/Geist%5Bwght%5D.ttf" \
    && echo "${GEIST_SHA256}  /usr/share/fonts/truetype/maskin/Geist[wght].ttf" | sha256sum -c - \
    && curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors -o "/usr/share/fonts/truetype/maskin/InstrumentSerif-Regular.ttf" \
       "https://raw.githubusercontent.com/google/fonts/${GOOGLE_FONTS_REF}/ofl/instrumentserif/InstrumentSerif-Regular.ttf" \
    && echo "${INSTRUMENT_SERIF_REGULAR_SHA256}  /usr/share/fonts/truetype/maskin/InstrumentSerif-Regular.ttf" | sha256sum -c - \
    && curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors -o "/usr/share/fonts/truetype/maskin/InstrumentSerif-Italic.ttf" \
       "https://raw.githubusercontent.com/google/fonts/${GOOGLE_FONTS_REF}/ofl/instrumentserif/InstrumentSerif-Italic.ttf" \
    && echo "${INSTRUMENT_SERIF_ITALIC_SHA256}  /usr/share/fonts/truetype/maskin/InstrumentSerif-Italic.ttf" | sha256sum -c - \
    && curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors -o "/usr/share/fonts/truetype/maskin/SchibstedGrotesk[wght].ttf" \
       "https://raw.githubusercontent.com/google/fonts/${GOOGLE_FONTS_REF}/ofl/schibstedgrotesk/SchibstedGrotesk%5Bwght%5D.ttf" \
    && echo "${SCHIBSTED_GROTESK_SHA256}  /usr/share/fonts/truetype/maskin/SchibstedGrotesk[wght].ttf" | sha256sum -c - \
    && fc-cache -f

# Fail the build if Pillow or cairosvg cannot load, or if fontconfig cannot
# find one of the brand families. A missing family otherwise only shows up
# when an agent draws a slide.
RUN python3 -c "import PIL, cairosvg" \
    && for family in "Geist" "Instrument Serif" "Schibsted Grotesk"; do \
         fc-list ":family=${family}" | grep -q . \
           || { echo "missing font family: ${family}" >&2; exit 1; }; \
       done

# Shared libraries headless Chromium needs to start. Sessions run as a
# non-root user and cannot apt-get, so a Chromium that a session downloads
# itself (playwright install chromium) exits at launch without these. Libraries
# only, no browser binary: the session fetches the version the repo under test
# pins. This is Playwright's chromium list for Debian 12 (the node:22-slim
# base); recheck it if the base distro changes. Fonts are installed separately.
RUN apt-get update && apt-get install -y --no-install-recommends \
    libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 \
    libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 \
    libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 \
    libxfixes3 libxkbcommon0 libxrandr2 \
    && rm -rf /var/lib/apt/lists/*

# Pre-install pnpm (avoids corepack runtime download stalling sessions)
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

# Pre-install Claude Code CLI (avoids npm install on every session start)
# Version is pinned because the stream-json I/O format is not stable across
# Claude Code releases — the interactive chat session parses these lines
# verbatim, so a silent CLI bump can break parsing. Bump this deliberately
# after re-validating the stream-json fixtures.
RUN npm install -g @anthropic-ai/claude-code@2.1.322

# Pre-install GitHub MCP server (static Go binary from the github-mcp stage).
# Baked in because sessions are microVMs with no Docker daemon. The --version
# run fails the image build if the binary is the wrong architecture.
COPY --from=github-mcp /server/github-mcp-server /usr/local/bin/github-mcp-server
RUN github-mcp-server --version

# Per-tool default-deny guard for customer-declared MCP servers. Single-file
# node script, no dependencies. The session launch config starts it in front of
# each guarded server: maskin-mcp-guard -- <real server command>. The --version
# run fails the image build if the script is missing or broken. The image label
# carries the wrapper version (read it without running the image: docker
# inspect), and the build fails if the label and the script's own version differ,
# so bump MASKIN_MCP_GUARD_VERSION together with VERSION in maskin-mcp-guard.js.
ARG MASKIN_MCP_GUARD_VERSION=0.1.0
LABEL io.maskin.mcp-guard.version=$MASKIN_MCP_GUARD_VERSION
COPY maskin-mcp-guard.js /usr/local/bin/maskin-mcp-guard
RUN chmod +x /usr/local/bin/maskin-mcp-guard \
    && test "$(maskin-mcp-guard --version)" = "maskin-mcp-guard ${MASKIN_MCP_GUARD_VERSION}"

# Non-root user (Claude Code refuses --dangerously-skip-permissions as root)
RUN useradd -m -s /bin/bash agent

# Agent workspace directory structure
RUN mkdir -p /agent/skills /agent/learnings /agent/memory /agent/workspace \
    && chown -R agent:agent /agent

WORKDIR /agent/workspace

COPY entrypoint.sh /entrypoint.sh
COPY agent-run.sh /agent-run.sh
COPY github-credential-helper.sh /agent-github-credential-helper.sh
COPY github-proxy-forwarder.cjs /github-proxy-forwarder.cjs
COPY mcp-scrub-env.jq /mcp-scrub-env.jq
COPY github-mcp-supervisor.cjs /github-mcp-supervisor.cjs
COPY strip-images-proxy.js /strip-images-proxy.js
COPY tool-loader.js /tool-loader.js
COPY tool-arg-repair.js /tool-arg-repair.js
COPY device-guard.js /device-guard.js
COPY input-stream.js /input-stream.js
COPY output-stream.js /output-stream.js
RUN chmod +x /entrypoint.sh /agent-run.sh /agent-github-credential-helper.sh

# PreToolUse hook on AskUserQuestion. The headless CLI has no TTY to render
# that tool on, so it fails the call outright; the hook redirects the question
# into the chat the agent is in instead. It is a no-op for autonomous sessions
# — see the script and POST /sessions/:id/ask for where that gate lives.
COPY hooks/ask-user-question.sh /agent-hooks/ask-user-question.sh
RUN chmod +x /agent-hooks/ask-user-question.sh

# Register workspace skills for the Claude Code harness. The harness walks
# ~/.claude/skills for SKILL.md files, but the agent-server stages workspace
# skills at /agent/skills (a mount on every dispatched session, populated by
# stageSessionSkills in the agent-server). Baking a single dir symlink at
# image build lets every session's Skill tool resolve staged skills with no
# per-session host-side work. Route decided by the spike (task bf2ab627,
# resolved 2026-09-25) — Case B, primary; the boot-time guard
# assert_skills_symlink in agent-run.sh is the check that this link is
# still present at runtime, since the spike could not verify the literal
# ~/.claude/skills path in-session (harness-write-protected).
RUN mkdir -p /home/agent/.claude \
    && ln -s /agent/skills /home/agent/.claude/skills
COPY claude-settings.json /home/agent/.claude/settings.json
RUN chown -R agent:agent /home/agent/.claude

ENTRYPOINT ["/entrypoint.sh"]
