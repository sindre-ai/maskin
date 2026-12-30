// Canonical source-item IDs and metadata for the Packaging compliance marketplace flow (slug
// packaging-compliance-loop). The bundle is a single agent, the Packaging Compliance Manager.
// Trigger and skill IDs are not listed as constants: they are derived per actor via
// `triggerIdsForActor` / `skillIdsForActor` in apps/dev/src/lib/marketplace-loops/loop-data.

export const PACKAGING_COMPLIANCE_LOOP_ACTOR_MANAGER = '6c1d2f4e-9b7a-4f3e-8a52-1e5d7c0b9a41'

export const PACKAGING_COMPLIANCE_LOOP_SLUG = 'packaging-compliance-loop'
export const PACKAGING_COMPLIANCE_LOOP_NAME = 'Packaging compliance'
export const PACKAGING_COMPLIANCE_LOOP_VERSION = '1.0.0'
export const PACKAGING_COMPLIANCE_LOOP_USE_CASE = 'Operations'
export const PACKAGING_COMPLIANCE_LOOP_BODY =
	'A digital employee, the Packaging Compliance Manager, holds one job: keep your packaging paperwork current from one uploaded sheet of packaging types and suppliers. It builds a register of every packaging type, lists data gaps first, drafts a supplier request for each type that lacks proof and a declaration for each type that has it, and every week reads the official rule pages you list to keep a rules page and a deadline list true. It connects to no system, and it never sends or signs anything: a person sends each request and signs each declaration, and every line it states is marked confirmed or unconfirmed with its source.'
