// Shared constants for the Product Analytics marketplace bundle (slug product-usage-loop).
//
// The bundle contains the Product Analyst, its three triggers (the Monday read, the daily
// anomaly check and the owner heartbeat), the two skills it loads, blank Dashboard and Health
// tabs, three targets without numbers and an install checklist. The flow description carries an
// empty Setup section the installer fills.
// Its data in data/product-usage-*.json is written to be workspace-neutral:
// it names no company, person, product, date or id, and it works with
// whichever product analytics tool the installer connects. With none
// connected, the Monday read says so once and stops.
//
// Exported so the seed config and its tests can share the exact same shape.
// Snapshot helpers live in ./loop-snapshot; snapshot data in ./loop-data.

import {
	PRODUCT_USAGE_ACTOR_ANALYST,
	PRODUCT_USAGE_LOOP_BODY,
	PRODUCT_USAGE_LOOP_NAME,
	PRODUCT_USAGE_LOOP_SLUG,
	PRODUCT_USAGE_LOOP_USE_CASE,
	PRODUCT_USAGE_LOOP_VERSION,
} from '@maskin/shared'
import productUsageViewsData from './data/product-usage-views.json'
import { skillIdsForActor, triggerIdsForActor } from './loop-data'
import type { LoopChecklist, LoopSettings } from './loop-settings'

export { actorSnapshot, skillSnapshot, triggerSnapshot } from './loop-snapshot'

// The install checklist: one parent task and one child per prerequisite, driven by the Product Analyst.
// Wording is workspace-neutral. Install creates them once, in the installer's workspace.
const PRODUCT_USAGE_CHECKLIST: LoopChecklist = {
	title: 'Product Analytics onboarding checklist',
	body: 'Everything the flow needs before its first weekly read can be trusted. Each child task is one prerequisite. Work every open child until all are done or discarded, ask the owner at most 3 questions at a time, each with your best guess, and report setup done only when every child is done or discarded.',
	driverSourceItemId: PRODUCT_USAGE_ACTOR_ANALYST,
	items: [
		{
			title: 'Connect the analytics tool',
			body: 'Needed: a product analytics tool such as PostHog, Mixpanel or Amplitude connected under integrations, and a check that it returns data. Connecting needs the owner to sign in or paste a key once, so tell them the steps in plain words. Done once a query returns real events.',
		},
		{
			title: 'Fill the Setup section',
			body: 'Needed: the Setup section of the flow description filled in: product and platforms, analytics tool and project, tracking plan, and how to leave out internal and test users. Propose a best guess for each line from what the analytics tool shows and ask the owner only to confirm or correct it.',
		},
		{
			title: 'Confirm the activation line',
			body: 'Needed: the person in charge of the product confirms what first value means for a new workspace. Propose the default from Setup or a better one from the events you see, and ask for a yes or a change. Write the confirmed line and the date in Setup.',
		},
		{
			title: 'Name the roles in Setup',
			body: 'Needed: who gets decisions and critical notices, who owns tracking fixes, the design counterpart, and the deck builder for the weekly briefing. Look at the people and agents in the workspace, propose one for each role, and ask the owner to confirm. A role nobody holds is written as none.',
		},
		{
			title: 'Set the three target numbers',
			body: 'Needed: a number, a deadline and an owner for each of the three targets on the flow. The person named in Setup sets them, together with the workspace coordinator if the workspace has one, starting from the baseline you measure in the first read. Until then each target is reported as not set.',
		},
		{
			title: 'Check the feed is healthy',
			body: 'Needed: human events on every day of the last 7 days and no gap over 24 hours, as the healthy-feed rule in Setup says. If it fails, say which days are missing and name the owner of tracking fixes from Setup.',
		},
		{
			title: 'Check the tabs and the deck builder',
			body: 'Needed: the Dashboard and Health tabs are pinned on the flow, and the deck builder named in Setup exists and can build the weekly deck. If no deck builder is named, say so and write none in Setup.',
		},
		{
			title: 'Review the first read and deck',
			body: 'Needed: the owner has read the first weekly read, the two tabs and the first briefing deck, and said what to change. Done once they have answered or told you it is fine.',
		},
	],
}

// What the flow page shows beside the tabs. Three targets ship, with no numbers and no owner: the
// person named in Setup sets them at install. The owner heartbeat keeps the actual of each current.
const PRODUCT_USAGE_SETTINGS: LoopSettings = {
	checklist: PRODUCT_USAGE_CHECKLIST,
	entryCondition:
		'The weekly read or the daily check finds a change, an anomaly, or a number that contradicts what the team believes.',
	closeCondition:
		'A finding is done when it is filed once as an insight with a recommended action, linked to the feature or bet it concerns, and, if critical, the person named in Setup has been notified. A read with nothing new counts as done and stays silent. With no product analytics tool connected the flow only says so, once.',
	tags: ['Product'],
	targets: [
		{
			label: 'Activation rate',
			source:
				'Manual. Share of new outside workspaces that reach first value within 7 days (first value is the activation line in Setup). Target not set: the person named in Setup sets the number, deadline and owner from the baseline of the first read. The owner heartbeat keeps the actual current.',
			actual: 0,
			target: 0,
		},
		{
			label: 'Insight follow-through',
			source:
				'Manual. Share of insights that get a home within 14 days: attached to a bet, handed to an owner who acted, or parked with a named wake event. Target not set: the person named in Setup sets the number, deadline and owner from the baseline of the first read. The owner heartbeat keeps the actual current.',
			actual: 0,
			target: 0,
		},
		{
			label: 'Areas readable',
			source:
				'Manual. Product areas with both a human success event and a human failure or drop-off event. Target not set: the person named in Setup sets the number, deadline and owner from the baseline of the first read. The owner heartbeat keeps the actual current.',
			actual: 0,
			target: 0,
		},
	],
}

export const PRODUCT_USAGE_LOOP = {
	slug: PRODUCT_USAGE_LOOP_SLUG,
	name: PRODUCT_USAGE_LOOP_NAME,
	version: PRODUCT_USAGE_LOOP_VERSION,
	useCase: PRODUCT_USAGE_LOOP_USE_CASE,
	settings: PRODUCT_USAGE_SETTINGS,
	description:
		'Reads how real people use your product and files sourced insights with a recommended action.',
	body: PRODUCT_USAGE_LOOP_BODY,
} as const

export const PRODUCT_USAGE_ACTOR_IDS = [PRODUCT_USAGE_ACTOR_ANALYST] as const

export const PRODUCT_USAGE_TRIGGER_IDS: readonly string[] =
	PRODUCT_USAGE_ACTOR_IDS.flatMap(triggerIdsForActor)

// A skill can be attached to more than one of the bundle's actors, so dedupe it: it is
// published once instead of colliding on the (loopId, itemType, sourceItemId) uniqueness
// the install path relies on.
export const PRODUCT_USAGE_SKILL_IDS: readonly string[] = [
	...new Set(PRODUCT_USAGE_ACTOR_IDS.flatMap(skillIdsForActor)),
]

// The flow page's tabs, in order. Dashboard and Health ship as blank starter pages; their live counter
// reads the installed flow's insights and shows zero in an empty workspace. See data/product-usage-views.json.
export const PRODUCT_USAGE_VIEW_IDS: readonly string[] = Object.values(productUsageViewsData)
	.sort((a, b) => a.position - b.position)
	.map((view) => view.id)
