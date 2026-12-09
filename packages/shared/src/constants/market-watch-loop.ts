// Canonical source-item IDs and metadata for the Competitor watch
// marketplace loop (install slug market-competitor-watch-loop, unchanged). The actors are the Market Researcher, Market Strategist and
// Briefing Owner. Trigger and skill IDs are not listed as constants: they are
// derived per actor via `triggerIdsForActor` / `skillIdsForActor` in
// apps/dev/src/lib/marketplace-loops/loop-data.

export const MARKET_WATCH_ACTOR_RESEARCHER = 'b8a5aee6-b884-4fdb-82fe-1968c3dbd0bb'
export const MARKET_WATCH_ACTOR_STRATEGIST = '7668f065-8179-461e-a908-77d80ecd54c0'
export const MARKET_WATCH_ACTOR_OWNER = '6617273e-ce12-4b6e-9108-949b07cc06a9'

export const MARKET_WATCH_LOOP_SLUG = 'market-competitor-watch-loop'
export const MARKET_WATCH_LOOP_NAME = 'Competitor watch'
// 1.3.4: the marketplace description is one sentence; the long text moved to the flow body (MARKET_WATCH_LOOP_BODY).
export const MARKET_WATCH_LOOP_VERSION = '1.3.4'
export const MARKET_WATCH_LOOP_USE_CASE = 'Discovery'
export const MARKET_WATCH_LOOP_BODY =
	'Keeps a living picture of what the competitors you name and the personal agents you can learn from are doing, and where your category is heading. Every week a researcher scans the web, files sourced insights and rewrites one briefing page. Every month the competitor list is re-checked and a strategist refreshes the long view. It runs on a schedule with no end state. An insight is done once it has been routed: clustered, scored, parked with a reason or discarded.'
