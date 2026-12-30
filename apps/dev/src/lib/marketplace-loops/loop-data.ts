// Static snapshot data for the template (workspace-neutral) marketplace loops.
//
// The actor system prompts + trigger action prompts are checked in as JSON here
// and seedMarketplaceLoops reads this data (by id) instead of running
// db.select() against local actors/triggers, and snapshots it into
// marketplace_loop_items.
//
// tools.mcpServers has already been stripped from every data/*.json file at
// capture time (it carried live plaintext secrets), so no credential is ever
// committed or published — see loop-snapshot.ts stripMcpServers for the
// redundant runtime guard.
//
// Actor/trigger/skill ids are globally unique UUIDs, so the per-loop snapshots
// are merged into one lookup per entity type below — every loop config calls
// the same getActorData/getTriggerData/getSkillData.

import accountingActorsData from './data/accounting-actors.json'
import accountingSkillsData from './data/accounting-skills.json'
import accountingTriggersData from './data/accounting-triggers.json'
import contentMarketingActorsData from './data/content-marketing-actors.json'
import contentMarketingSkillsData from './data/content-marketing-skills.json'
import contentMarketingTriggersData from './data/content-marketing-triggers.json'
import contentMarketingViewsData from './data/content-marketing-views.json'
import customerVoiceActorsData from './data/customer-voice-actors.json'
import customerVoiceSkillsData from './data/customer-voice-skills.json'
import customerVoiceTriggersData from './data/customer-voice-triggers.json'
import customerVoiceViewsData from './data/customer-voice-views.json'
import discoveryActorsData from './data/discovery-actors.json'
import discoverySkillsData from './data/discovery-skills.json'
import discoveryTriggersData from './data/discovery-triggers.json'
import discoveryViewsData from './data/discovery-views.json'
import knowledgeWikiActorsData from './data/knowledge-wiki-actors.json'
import knowledgeWikiSkillsData from './data/knowledge-wiki-skills.json'
import knowledgeWikiTriggersData from './data/knowledge-wiki-triggers.json'
import knowledgeWikiViewsData from './data/knowledge-wiki-views.json'
import marketWatchActorsData from './data/market-watch-actors.json'
import marketWatchSkillsData from './data/market-watch-skills.json'
import marketWatchTriggersData from './data/market-watch-triggers.json'
import meetingLoopActorsData from './data/meeting-loop-actors.json'
import meetingLoopSkillsData from './data/meeting-loop-skills.json'
import meetingLoopTriggersData from './data/meeting-loop-triggers.json'
import packagingComplianceActorsData from './data/packaging-compliance-actors.json'
import packagingComplianceSkillsData from './data/packaging-compliance-skills.json'
import packagingComplianceTriggersData from './data/packaging-compliance-triggers.json'
import presentationDesignerActorsData from './data/presentation-designer-actors.json'
import presentationDesignerSkillsData from './data/presentation-designer-skills.json'
import productDeliveryActorsData from './data/product-delivery-actors.json'
import productDeliverySkillsData from './data/product-delivery-skills.json'
import productDeliveryTriggersData from './data/product-delivery-triggers.json'
import productReleaseActorsData from './data/product-release-actors.json'
import productReleaseSkillsData from './data/product-release-skills.json'
import productReleaseTriggersData from './data/product-release-triggers.json'
import productUsageActorsData from './data/product-usage-actors.json'
import productUsageSkillsData from './data/product-usage-skills.json'
import productUsageTriggersData from './data/product-usage-triggers.json'
import productUsageViewsData from './data/product-usage-views.json'
import signalIntakeActorsData from './data/signal-intake-actors.json'
import signalIntakeSkillsData from './data/signal-intake-skills.json'
import signalIntakeTriggersData from './data/signal-intake-triggers.json'
import supplierWatchActorsData from './data/supplier-watch-actors.json'
import supplierWatchSkillsData from './data/supplier-watch-skills.json'
import supplierWatchTriggersData from './data/supplier-watch-triggers.json'
import workspaceImprovementsSkillsData from './data/workspace-improvements-skills.json'
import workspaceImprovementsTriggersData from './data/workspace-improvements-triggers.json'
import workspaceImprovementsViewsData from './data/workspace-improvements-views.json'
import type { LoopSettings } from './loop-settings'
import type {
	ActorSnapshotSource,
	SkillSnapshotSource,
	TriggerSnapshotSource,
} from './loop-snapshot'
import type { ViewSnapshotSource } from './view-snapshot'

export interface ActorData extends ActorSnapshotSource {
	id: string
}

export interface TriggerData extends TriggerSnapshotSource {
	id: string
	workspaceId: string
}

export interface SkillData extends SkillSnapshotSource {
	id: string
	workspaceId: string
	// Source actor ids (from the Development workspace's agent_skills rows)
	// this skill is attached to. Captured once at fetch time alongside the
	// skill content — see skillIdsForActor for the inverse lookup.
	attachedActorIds: string[]
}

// A custom view (tab) a bundle ships. The id is a stable id minted for the tab:
// it is the source_item_id the install and version-push paths match on.
export interface ViewData extends ViewSnapshotSource {
	id: string
}

// Shape shared by every marketplace Loop bundle (./discovery-loop,
// ./market-watch-loop, ./signal-intake-loop, ./meeting-loop, ./product-release-loop, ./product-delivery-loop, ./customer-voice-loop, ./content-marketing-loop, ./product-usage-loop, ./accounting-loop) so dev-bootstrap.ts's MARKETPLACE_SEED_CONFIGS can treat
// them uniformly.
export interface MarketplaceLoopSeedConfig {
	loop: {
		slug: string
		name: string
		version: string
		useCase: string
		// One short sentence for the marketplace and install screens.
		description: string
		// The long text the installed flow carries as its body, which its agents read. Stored in loop_settings.
		body?: string
		// Entry/close conditions, tags and starter targets for the loop page. Optional.
		settings?: LoopSettings
	}
	actorIds: readonly string[]
	// Role ids (see ROLE_ACTOR_PREFIX) for agents the bundle does not ship: triggers and skills name
	// them, and install binds them to the workspace's own agent of that role. Optional.
	roleActorIds?: readonly string[]
	triggerIds: readonly string[]
	skillIds: readonly string[]
	// Custom views the bundle ships, in tab order. Optional: most bundles ship none.
	viewIds?: readonly string[]
}

const actorsById: Record<string, ActorData> = {
	...(accountingActorsData as Record<string, ActorData>),
	...(marketWatchActorsData as Record<string, ActorData>),
	...(meetingLoopActorsData as Record<string, ActorData>),
	...(presentationDesignerActorsData as Record<string, ActorData>),
	...(discoveryActorsData as Record<string, ActorData>),
	...(productDeliveryActorsData as Record<string, ActorData>),
	...(productReleaseActorsData as Record<string, ActorData>),
	...(customerVoiceActorsData as Record<string, ActorData>),
	...(contentMarketingActorsData as Record<string, ActorData>),
	...(knowledgeWikiActorsData as Record<string, ActorData>),
	...(productUsageActorsData as Record<string, ActorData>),
	...(signalIntakeActorsData as Record<string, ActorData>),
	...(supplierWatchActorsData as Record<string, ActorData>),
	...(packagingComplianceActorsData as Record<string, ActorData>),
}

const triggersById: Record<string, TriggerData> = {
	...(accountingTriggersData as Record<string, TriggerData>),
	...(marketWatchTriggersData as Record<string, TriggerData>),
	...(meetingLoopTriggersData as Record<string, TriggerData>),
	...(discoveryTriggersData as Record<string, TriggerData>),
	...(productDeliveryTriggersData as Record<string, TriggerData>),
	...(productReleaseTriggersData as Record<string, TriggerData>),
	...(customerVoiceTriggersData as Record<string, TriggerData>),
	...(contentMarketingTriggersData as Record<string, TriggerData>),
	...(knowledgeWikiTriggersData as Record<string, TriggerData>),
	...(productUsageTriggersData as Record<string, TriggerData>),
	...(signalIntakeTriggersData as Record<string, TriggerData>),
	...(supplierWatchTriggersData as Record<string, TriggerData>),
	...(packagingComplianceTriggersData as Record<string, TriggerData>),
	...(workspaceImprovementsTriggersData as Record<string, TriggerData>),
}

const skillsById: Record<string, SkillData> = {
	...(accountingSkillsData as Record<string, SkillData>),
	...(marketWatchSkillsData as Record<string, SkillData>),
	...(meetingLoopSkillsData as Record<string, SkillData>),
	...(presentationDesignerSkillsData as Record<string, SkillData>),
	...(discoverySkillsData as Record<string, SkillData>),
	...(productDeliverySkillsData as Record<string, SkillData>),
	...(productReleaseSkillsData as Record<string, SkillData>),
	...(customerVoiceSkillsData as Record<string, SkillData>),
	...(contentMarketingSkillsData as Record<string, SkillData>),
	...(knowledgeWikiSkillsData as Record<string, SkillData>),
	...(productUsageSkillsData as Record<string, SkillData>),
	...(signalIntakeSkillsData as Record<string, SkillData>),
	...(supplierWatchSkillsData as Record<string, SkillData>),
	...(packagingComplianceSkillsData as Record<string, SkillData>),
	...(workspaceImprovementsSkillsData as Record<string, SkillData>),
}

const viewsById: Record<string, ViewData> = {
	...(discoveryViewsData as Record<string, ViewData>),
	...(customerVoiceViewsData as Record<string, ViewData>),
	...(contentMarketingViewsData as Record<string, ViewData>),
	...(knowledgeWikiViewsData as Record<string, ViewData>),
	...(productUsageViewsData as Record<string, ViewData>),
	...(workspaceImprovementsViewsData as Record<string, ViewData>),
}

export function getActorData(id: string): ActorData {
	const actor = actorsById[id]
	if (!actor) throw new Error(`actor ${id} not found in the captured actor data`)
	return actor
}

export function getTriggerData(id: string): TriggerData {
	const trigger = triggersById[id]
	if (!trigger) throw new Error(`trigger ${id} not found in the captured trigger data`)
	return trigger
}

// Every trigger whose targetActorId is this actor, in the captured order. This
// is how each single-agent loop (and each bundle) picks up its wiring
// without hardcoding a per-trigger id list that drifts from the live workspace.
export function triggerIdsForActor(actorId: string): string[] {
	return Object.values(triggersById)
		.filter((trigger) => trigger.targetActorId === actorId)
		.map((trigger) => trigger.id)
}

export function getSkillData(id: string): SkillData {
	const skill = skillsById[id]
	if (!skill) throw new Error(`skill ${id} not found in the captured skill data`)
	return skill
}

// Every skill whose attachedActorIds includes this actor, in the captured
// order — the inverse of triggerIdsForActor's targetActorId filter.
export function skillIdsForActor(actorId: string): string[] {
	return Object.values(skillsById)
		.filter((skill) => skill.attachedActorIds.includes(actorId))
		.map((skill) => skill.id)
}

export function getViewData(id: string): ViewData {
	const view = viewsById[id]
	if (!view) throw new Error(`view ${id} not found in the captured view data`)
	return view
}
