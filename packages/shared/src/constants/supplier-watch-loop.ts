// Canonical source-item IDs and metadata for the Supplier watch marketplace
// flow (slug supplier-watch-loop). The bundle is a single agent, the Supplier
// Manager. Trigger and skill IDs are not listed as constants: they are derived
// per actor via `triggerIdsForActor` / `skillIdsForActor` in
// apps/dev/src/lib/marketplace-loops/loop-data.

export const SUPPLIER_WATCH_LOOP_ACTOR_SUPPLIER_MANAGER = '87779765-26b8-473a-8508-3d0952434666'

export const SUPPLIER_WATCH_LOOP_SLUG = 'supplier-watch-loop'
export const SUPPLIER_WATCH_LOOP_NAME = 'Supplier watch'
// 1.0.1: the marketplace description is one sentence; the long text moved to the flow body (SUPPLIER_WATCH_LOOP_BODY).
export const SUPPLIER_WATCH_LOOP_VERSION = '1.0.1'
export const SUPPLIER_WATCH_LOOP_USE_CASE = 'Operations'
export const SUPPLIER_WATCH_LOOP_BODY =
	'A digital employee, the Supplier Manager, holds one job: keep what you know about your suppliers and their products true and current. Every week it reads your supplier sites and data sheets, and every weekday your supplier mail once you name a mailbox, then files each change against your product records and tells you when a supplier change touches one of your products. It brings the Products type with it, asks for your suppliers and products first, and sends nothing to a supplier.'
