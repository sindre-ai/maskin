// The loop-page settings a marketplace loop ships: entry condition, close condition, tags,
// starter targets, an optional onboarding checklist and optional extensions. Stored as one jsonb column on marketplace_loops (loop_settings) and copied
// onto the installer's loop object (metadata.entry_condition and so on) at install and on a
// version push.

import { loopTargetSchema, normalizeTags } from '@maskin/shared'
import { z } from 'zod'

// A shipped target never carries an owner: actor ids from the publishing workspace do not exist
// in the installer's workspace.
const shippedTargetSchema = loopTargetSchema.omit({ ownerActorId: true })

// An onboarding checklist a flow ships: one parent task and one child task per prerequisite. Install
// creates them once in the installer's workspace (see services/loop-checklist-provisioning.ts).
// driverSourceItemId is the template id of the bundled agent (or the role id of a workspace agent)
// that drives them, resolved to the installed agent at install. It is not copied onto the loop object.
export const loopChecklistSchema = z.object({
	title: z.string().min(1),
	body: z.string().min(1),
	driverSourceItemId: z.string().min(1).optional(),
	items: z.array(z.object({ title: z.string().min(1), body: z.string().min(1) })).min(1),
})
export type LoopChecklist = z.infer<typeof loopChecklistSchema>

// An extension (object types with their statuses, fields and relationship types) a flow brings
// along, so the flow's agents have the types they write to. Install adds it to the workspace
// settings only when the workspace does not have it yet (see services/loop-extensions.ts).
const shippedFieldSchema = z.object({
	name: z.string().min(1),
	type: z.enum(['text', 'number', 'date', 'enum', 'boolean']),
	required: z.boolean().optional(),
	values: z.array(z.string().min(1)).optional(),
})
export const shippedExtensionSchema = z.object({
	id: z.string().regex(/^[a-z][a-z0-9_]*$/),
	name: z.string().min(1),
	objectTypes: z
		.array(
			z.object({
				type: z.string().regex(/^[a-z][a-z0-9_]*$/),
				displayName: z.string().min(1),
				statuses: z.array(z.string().min(1)).min(1),
				fields: z.array(shippedFieldSchema).optional(),
				relationshipTypes: z.array(z.string().min(1)).optional(),
			}),
		)
		.min(1),
})
export type ShippedExtension = z.infer<typeof shippedExtensionSchema>

export const loopSettingsSchema = z.object({
	// The long text the installed flow object carries as its body (the agents read it). The marketplace
	// description column holds one short sentence instead. Without it the description is used as the body.
	body: z.string().min(1).optional(),
	entryCondition: z.string().min(1).optional(),
	closeCondition: z.string().min(1).optional(),
	// Which statuses count as done, per object type the flow works on, for types the built-in list
	// does not cover (a type the flow's own extension brings, or one the workspace defines). Copied
	// onto the installed flow as metadata.closed_statuses. The loops lint requires an entry for every
	// such type a bundle's triggers or extensions use.
	closedStatuses: z.record(z.array(z.string().min(1)).min(1)).optional(),
	tags: z.array(z.string().min(1)).optional(),
	targets: z.array(shippedTargetSchema).optional(),
	checklist: loopChecklistSchema.optional(),
	// Extensions the flow needs, added to the installer's workspace if missing. Never changes a type
	// or extension the workspace already has.
	extensions: z.array(shippedExtensionSchema).optional(),
	// A workspace that already has a hand-made flow with this name keeps it: install links that flow
	// to the marketplace instead of creating a second one (see services/loop-install.ts).
	adoptExisting: z.boolean().optional(),
	// With adoptExisting: names of the adopted flow's old triggers this bundle replaces. Only a trigger
	// with one of these names, running on an agent the install bound, is switched off.
	replacesTriggerNames: z.array(z.string().min(1)).optional(),
	// A listing that is one agent, not a flow: install creates the agent, its skills and the install
	// record, but no flow page, no flow setup chat and no checklist. The agent says hello in a direct
	// message instead (see routes/installed-loops.ts). Without this field here the zod parse would
	// drop it and the listing would install as an empty flow.
	agentOnly: z.boolean().optional(),
	// With agentOnly: where the new agent should look first to fit the person, in plain words (for
	// example knowledge pages and files for a design style). Passed to the hello scan.
	firstLook: z.string().min(1).optional(),
})
export type LoopSettings = z.infer<typeof loopSettingsSchema>

// Reads the stored column back; anything that does not parse is treated as "ships no settings"
// so a bad row cannot fail an install.
export function readLoopSettings(raw: unknown): LoopSettings | null {
	const parsed = loopSettingsSchema.safeParse(raw)
	return parsed.success ? parsed.data : null
}

const SHIPPED_KEY = 'shipped_loop_settings'
type Meta = Record<string, unknown>

// The text the loop object gets: entry_condition, close_condition and tags.
function textMetadata(settings: LoopSettings): Meta {
	const out: Meta = {}
	if (settings.entryCondition) out.entry_condition = settings.entryCondition
	if (settings.closeCondition) out.close_condition = settings.closeCondition
	if (settings.tags) out.tags = normalizeTags(settings.tags)
	return out
}

// Metadata for a new install: the text, the starter targets, and a copy of the text as shipped
// so a later version push can tell an untouched loop from one a workspace has edited.
export function loopSettingsForInstall(settings: LoopSettings | null): Meta {
	if (!settings) return {}
	const text = textMetadata(settings)
	const out: Meta = { ...text }
	if (Object.keys(text).length > 0) out[SHIPPED_KEY] = text
	if (settings.targets && settings.targets.length > 0) out.targets = settings.targets
	if (settings.closedStatuses) out.closed_statuses = settings.closedStatuses
	return out
}

// Metadata to merge into an existing install on a version push. A field is refreshed only when
// the loop is still on the text it was installed with, or has none. An edited field is kept.
// A field already on the new shipped text, with the shipped copy to match, is left alone.
// A loop installed before settings existed has no shipped copy, so it only gets fields it lacks.
// Targets only seed a loop that has none, since the loop's agents keep their actuals.
export function loopSettingsPatch(settings: LoopSettings | null, current: Meta | null): Meta {
	if (!settings) return {}
	const meta = current ?? {}
	const shipped = (meta[SHIPPED_KEY] as Meta | undefined) ?? {}
	const patch: Meta = {}
	const nextShipped: Meta = { ...shipped }
	for (const [key, next] of Object.entries(textMetadata(settings))) {
		const cur = meta[key]
		const nextJson = JSON.stringify(next)
		const untouched =
			cur === undefined ||
			cur === null ||
			cur === '' ||
			(key in shipped && JSON.stringify(cur) === JSON.stringify(shipped[key]))
		if (!untouched) continue
		if (JSON.stringify(cur) === nextJson && JSON.stringify(shipped[key]) === nextJson) continue
		patch[key] = next
		nextShipped[key] = next
	}
	if (Object.keys(patch).length > 0) patch[SHIPPED_KEY] = nextShipped
	const hasTargets = Array.isArray(meta.targets) && meta.targets.length > 0
	if (!hasTargets && settings.targets && settings.targets.length > 0)
		patch.targets = settings.targets
	// Close statuses only fill types the installed flow has no entry for, so an edit is kept.
	if (settings.closedStatuses) {
		const current =
			meta.closed_statuses && typeof meta.closed_statuses === 'object'
				? (meta.closed_statuses as Record<string, string[]>)
				: {}
		const missing = Object.entries(settings.closedStatuses).filter(([type]) => !(type in current))
		if (missing.length > 0) patch.closed_statuses = { ...current, ...Object.fromEntries(missing) }
	}
	return patch
}
