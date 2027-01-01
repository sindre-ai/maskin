// Shared constants for the Content Marketing Flow marketplace bundle (slug content-marketing-loop).
//
// The bundle contains four agents (Social Content Lead, Content Researcher, Content Editor and
// Social Content Creator), the ten triggers that drive them, eight skills (two written for this flow,
// the rest house skills shared with other bundles), the content type the posts are written to, an
// onboarding checklist and three tabs (Calendar, Ideas, Results). The snapshot data is written to
// be workspace-neutral and lives in data/content-marketing-*.json.
//
// Nothing that posts or reads a channel ships. LinkedIn, YouTube, Instagram and Facebook
// connections and any analytics tool are connected by the installer after install, and the
// checklist asks for them. A post whose channel is not connected is handed to its account owner.
//
// Exported so the seed config and its tests can share the exact same shape.
// Snapshot helpers live in ./loop-snapshot; snapshot data in ./loop-data.

import {
	CONTENT_MARKETING_ACTOR_CREATOR,
	CONTENT_MARKETING_ACTOR_EDITOR,
	CONTENT_MARKETING_ACTOR_LEAD,
	CONTENT_MARKETING_ACTOR_RESEARCHER,
	CONTENT_MARKETING_LOOP_BODY,
	CONTENT_MARKETING_LOOP_NAME,
	CONTENT_MARKETING_LOOP_SLUG,
	CONTENT_MARKETING_LOOP_USE_CASE,
	CONTENT_MARKETING_LOOP_VERSION,
} from '@maskin/shared'
import contentMarketingViewsData from './data/content-marketing-views.json'
import { skillIdsForActor, triggerIdsForActor } from './loop-data'
import type { LoopChecklist, LoopSettings, ShippedExtension } from './loop-settings'

export { actorSnapshot, skillSnapshot, triggerSnapshot } from './loop-snapshot'

// The Content type: one object per post, with the fields the flow reads and writes. Install adds
// it only when the workspace has no type with this name, so a workspace that already uses Content
// for something else keeps its own statuses and fields.
export const CONTENT_MARKETING_CONTENT_EXTENSION: ShippedExtension = {
	id: 'content',
	name: 'Content',
	objectTypes: [
		{
			type: 'content',
			displayName: 'Content',
			statuses: [
				'new',
				'planning',
				'in_progress',
				'in_review',
				'approved',
				'published',
				'live',
				'archived',
			],
			fields: [
				{ name: 'flow', type: 'text' },
				{
					name: 'platform',
					type: 'enum',
					values: ['linkedin', 'instagram', 'facebook', 'youtube'],
				},
				{ name: 'account', type: 'text' },
				{
					name: 'content_type',
					type: 'enum',
					values: ['linkedin_post', 'youtube_video', 'instagram_post', 'facebook_post'],
				},
				{ name: 'audience', type: 'text' },
				{ name: 'cluster', type: 'text' },
				{ name: 'cta', type: 'text' },
				{ name: 'priority_score', type: 'number' },
				{ name: 'scheduled_date', type: 'date' },
				{ name: 'post_time', type: 'text' },
				{ name: 'post_url', type: 'text' },
				{ name: 'live_at', type: 'date' },
				{ name: 'impressions', type: 'number' },
				{ name: 'clicks', type: 'number' },
				{ name: 'engagement_7d', type: 'number' },
				{ name: 'read_2d_at', type: 'date' },
				{ name: 'read_7d_at', type: 'date' },
				{ name: 'learning', type: 'enum', values: ['more', 'same', 'less'] },
			],
		},
	],
}

// The setup checklist install turns into tasks: one parent and one child per prerequisite, all
// driven by the Social Content Lead. The briefing and the planning triggers wait for the accounts
// page, which the first child produces.
const CONTENT_MARKETING_CHECKLIST: LoopChecklist = {
	title: 'Content Marketing Flow onboarding checklist',
	body: 'Everything the flow needs before the weekly planning means anything. Each child task is one prerequisite. Work every open child until all are done or discarded, ask the owner at most 3 questions at a time, and report setup done only when every child is done or discarded.',
	driverSourceItemId: CONTENT_MARKETING_ACTOR_LEAD,
	items: [
		{
			title: 'Name the posting accounts',
			body: 'Needed: every account that should post, with its platform (LinkedIn, Instagram, Facebook or YouTube), an account key written in metadata.account (for example company_page), its owner (a person), how often it posts (default one post a day) and the best posting time. Offer a draft from what the workspace already knows and ask the owner to confirm it. Done once the knowledge page titled Content accounts and voice lists each account with these fields.',
		},
		{
			title: 'Get the voice for each account',
			body: 'Needed: for each account, three real posts the owner is proud of, a few sentences on how that account sounds, and the topics that are in and out of bounds. Never invent samples. Record them on the Content accounts and voice page under each account. Until a sample exists, posts for that account stay at planning and are not written.',
		},
		{
			title: 'Connect the posting channels',
			body: 'Needed: which channels the agents may post to. LinkedIn and YouTube are connected as integrations, Instagram through a saved login on the agent computer. Facebook is not posted through a saved login, because its two-step sign-in check blocks it: a Facebook post is handed to the account owner as a task with the final text and the time. Ask the owner which of these to connect and what to do about the rest. Say plainly that a channel that is not connected is handled by hand: the creator makes a task for the account owner with the final text and the time. Done once each account has a posting route or a recorded decision to post by hand.',
		},
		{
			title: 'Connect analytics (optional)',
			body: 'Needed: a way to read post numbers. Platform insights come through the connected channels. If the workspace has a web analytics tool, connect it read only so visits from posts can be read. Done once the owner has connected it or said to skip it. Without it the weekly reads say unmeasured, which is correct.',
		},
		{
			title: 'Name who can hold a post',
			body: 'Needed: for each account, the person who may write hold on a post before it goes out. Posts go out on their date unless that person holds them, so tell them where to look: the Calendar tab shows what is planned. Record the name on the Content accounts and voice page.',
		},
	],
}

// What the flow page shows beside the tabs. One target ships: the weekday measure trigger updates
// the row with this exact label from its own count. Posts waiting is left out: its goal is a ceiling,
// and the flow page reads every target as a number to reach.
const CONTENT_MARKETING_SETTINGS: LoopSettings = {
	entryCondition:
		'A content object with metadata.flow = social_post is created at status new, from the weekly source sweep or the weekly proposals.',
	closeCondition:
		'The post is live and has its 7 day numbers read (it leaves the flow then), or it is archived before posting.',
	closedStatuses: { content: ['live', 'archived'] },
	tags: ['Marketing'],
	targets: [
		{
			label: 'Posts live',
			source:
				'Posts that went live in the last 7 days, counted each weekday by the measure trigger from the live dates. The starting goal is one a day on one account: change it to match your accounts. Not counted yet.',
			actual: 0,
			target: 7,
			pace_policy: 'window',
		},
	],
	checklist: CONTENT_MARKETING_CHECKLIST,
	extensions: [CONTENT_MARKETING_CONTENT_EXTENSION],
}

export const CONTENT_MARKETING_LOOP = {
	slug: CONTENT_MARKETING_LOOP_SLUG,
	name: CONTENT_MARKETING_LOOP_NAME,
	version: CONTENT_MARKETING_LOOP_VERSION,
	useCase: CONTENT_MARKETING_LOOP_USE_CASE,
	settings: CONTENT_MARKETING_SETTINGS,
	description:
		'Runs your weekly LinkedIn, Instagram, Facebook and YouTube posts from idea to measured result.',
	body: CONTENT_MARKETING_LOOP_BODY,
} as const

export const CONTENT_MARKETING_ACTOR_IDS = [
	CONTENT_MARKETING_ACTOR_LEAD,
	CONTENT_MARKETING_ACTOR_RESEARCHER,
	CONTENT_MARKETING_ACTOR_EDITOR,
	CONTENT_MARKETING_ACTOR_CREATOR,
] as const

export const CONTENT_MARKETING_TRIGGER_IDS: readonly string[] =
	CONTENT_MARKETING_ACTOR_IDS.flatMap(triggerIdsForActor)

// A skill can be attached to more than one of the bundle's actors, so dedupe it: it is published
// once instead of colliding on the (loopId, itemType, sourceItemId) uniqueness the install path
// relies on.
export const CONTENT_MARKETING_SKILL_IDS: readonly string[] = [
	...new Set(CONTENT_MARKETING_ACTOR_IDS.flatMap(skillIdsForActor)),
]

// The flow page's tabs, in order. Calendar and Ideas read live content objects, so they work in any
// workspace and show an empty list when nothing is planned. Results ships as a starter page the lead
// refreshes each Monday, with live counters scoped to this flow. See data/content-marketing-views.json.
export const CONTENT_MARKETING_VIEW_IDS: readonly string[] = Object.values(
	contentMarketingViewsData,
)
	.sort((a, b) => a.position - b.position)
	.map((view) => view.id)
