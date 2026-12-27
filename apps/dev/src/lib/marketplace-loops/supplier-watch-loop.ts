// Shared constants for the Supplier watch marketplace bundle (slug supplier-watch-loop).
//
// The bundle contains the Supplier Manager, plus every trigger and skill attached to it, and the
// Products extension the agent writes to. Its snapshot data is written to be workspace-neutral and
// lives in data/supplier-watch-*.json. The supplier mailbox and any ERP or PIM connection are not
// shipped: the installer connects them after install, and the onboarding checklist asks for them.
//
// Exported so the seed config and its tests can share the exact same shape.
// Snapshot helpers live in ./loop-snapshot; snapshot data in ./loop-data.

import {
	SUPPLIER_WATCH_LOOP_ACTOR_SUPPLIER_MANAGER,
	SUPPLIER_WATCH_LOOP_BODY,
	SUPPLIER_WATCH_LOOP_NAME,
	SUPPLIER_WATCH_LOOP_SLUG,
	SUPPLIER_WATCH_LOOP_USE_CASE,
	SUPPLIER_WATCH_LOOP_VERSION,
} from '@maskin/shared'
import { skillIdsForActor, triggerIdsForActor } from './loop-data'
import type { LoopChecklist, LoopSettings, ShippedExtension } from './loop-settings'

// The Products type: one object per product, with the change markers a publishing flow reads.
// Install adds it only when the workspace has no extension or type with these names.
export const SUPPLIER_WATCH_PRODUCTS_EXTENSION: ShippedExtension = {
	id: 'products',
	name: 'Products',
	objectTypes: [
		{
			type: 'product',
			displayName: 'Product',
			statuses: ['active', 'changing', 'end_of_life', 'archived'],
			fields: [
				{ name: 'sku', type: 'text' },
				{ name: 'supplier_item_no', type: 'text' },
				{ name: 'own_item_no', type: 'text' },
				{ name: 'barcode', type: 'text' },
				{ name: 'family', type: 'text' },
				{ name: 'supplier_name', type: 'text' },
				{ name: 'kind', type: 'enum', values: ['supplied', 'own', 'both'] },
				{ name: 'approvals', type: 'text' },
				{ name: 'standards', type: 'text' },
				{ name: 'lead_time', type: 'text' },
				{ name: 'purchase_price', type: 'text' },
				{ name: 'changed_on', type: 'date' },
				{ name: 'checked_on', type: 'date' },
				{ name: 'changed_fields', type: 'text' },
				{
					name: 'source_system',
					type: 'enum',
					values: ['supplier_watch', 'erp', 'pim', 'spreadsheet', 'manual'],
				},
				{ name: 'external_id', type: 'text' },
				{ name: 'user_entered_fields', type: 'text' },
			],
			relationshipTypes: ['supplied_by', 'made_from', 'described_by'],
		},
	],
}

// The setup checklist install turns into tasks: one parent and one child per prerequisite, all
// driven by the Supplier Manager. The owner heartbeat finds the parent and the first two children
// by these titles.
const SUPPLIER_WATCH_CHECKLIST: LoopChecklist = {
	title: 'Supplier Manager onboarding checklist',
	body: 'Everything the flow needs before the weekly sweep means anything. Each child task is one prerequisite. Work every open child until all are done or discarded, ask the owner at most 3 questions at a time, and report setup done only when every child is done or discarded. The sweep waits until a supplier and a product source both exist.',
	driverSourceItemId: SUPPLIER_WATCH_LOOP_ACTOR_SUPPLIER_MANAGER,
	items: [
		{
			title: 'Get supplier list',
			body: 'Needed: who the company buys from, as company records with role supplier, each with a website and a contact. Look first at CRM companies with role supplier, supplier names on invoices in a connected accounting tool (read only) and sender domains in a connected mailbox, then offer what you found as a draft list to confirm. If the company has an ERP, its supplier register is the better source. Done once the owner has confirmed the list and the Supplier watch list page holds each supplier and its sources.',
		},
		{
			title: 'Get product list or ERP and PIM link',
			body: "Needed: the products and the supplier products they depend on, as product objects with source_system and external_id set. Ask which ERP or PIM holds the product data, then take the first route that works: a connected integration read read-only, an export the owner drops in the chat (show the column mapping and the first 5 rows before importing the rest), or the owner's own data sheets or a plain list with supplier item numbers, starting with the 5 to 10 that matter most. Never write back to the ERP or PIM. Done once at least one product source exists and the rest has a plan.",
		},
		{
			title: 'Name who reads alerts',
			body: 'Needed: the person who reads alerts and decides on change proposals, and the mode they want (every change, only risky changes, or everything and tell them after). Default to every change. Record the answer on the Supplier watch settings page in their words, with who set it and when.',
		},
		{
			title: 'Get a marked-up data sheet',
			body: 'Needed: one real data sheet the owner has had back from a supplier with values crossed out or commented, to test the reading on. Read it as a scan if needed, show what you read, and ask the owner whether the readings were right. Until that is confirmed, every change read from a mark is proposed at low confidence and never applied on its own.',
		},
		{
			title: 'Name the supplier mailbox',
			body: 'Needed: the mailbox or forwarding address supplier mail arrives in, connected with read access. Record it on the Supplier watch list page. Once it is recorded, the weekday mail sweep is switched on. If no mailbox can be connected, say so once and leave the sweep off.',
		},
	],
}

// What the flow page shows beside the tabs. No targets ship: no bundled trigger keeps a target's
// actual current under a fixed label.
const SUPPLIER_WATCH_LOOP_SETTINGS: LoopSettings = {
	entryCondition:
		'A supplier and a product are on file, and a source is on the watch list or a supplier email about a product arrives.',
	closeCondition:
		'A finding is done once the user has seen it and marked it acted on, dismissed or no change. The flow itself is a continuous watch.',
	closedStatuses: { product: ['end_of_life', 'archived'] },
	tags: ['Operations'],
	checklist: SUPPLIER_WATCH_CHECKLIST,
	extensions: [SUPPLIER_WATCH_PRODUCTS_EXTENSION],
}

export const SUPPLIER_WATCH_LOOP = {
	slug: SUPPLIER_WATCH_LOOP_SLUG,
	name: SUPPLIER_WATCH_LOOP_NAME,
	version: SUPPLIER_WATCH_LOOP_VERSION,
	useCase: SUPPLIER_WATCH_LOOP_USE_CASE,
	settings: SUPPLIER_WATCH_LOOP_SETTINGS,
	description:
		'Keeps what you know about suppliers and their products current, and tells you when a supplier change touches yours.',
	body: SUPPLIER_WATCH_LOOP_BODY,
} as const

export const SUPPLIER_WATCH_ACTOR_IDS = [SUPPLIER_WATCH_LOOP_ACTOR_SUPPLIER_MANAGER] as const

export const SUPPLIER_WATCH_TRIGGER_IDS: readonly string[] =
	SUPPLIER_WATCH_ACTOR_IDS.flatMap(triggerIdsForActor)

export const SUPPLIER_WATCH_SKILL_IDS: readonly string[] = [
	...new Set(SUPPLIER_WATCH_ACTOR_IDS.flatMap(skillIdsForActor)),
]
