import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { recordSendOutcome } from '../../../send-closure'
import { type AccessChange, checkAccessChangeApproval } from './access-change'
import { claimAccessApproval, releaseAccessApproval } from './access-claim'
import { type GraphRequest, graphRequest } from './graph'
import { type MetaMcpContext, metaToken } from './mcp-server'
import { type MetaToolOutcome, metaError, ok, refused, runMetaTool } from './tool-call'

/**
 * People and assets: read and edit Page info, list Page roles, business people, assets and system
 * users, assign and remove a Page role, invite a business person. Tech spec: Tools, decisions 2 and 5.
 *
 * All of it runs on the ADMIN token and never the system token, so a leak of the posting token
 * cannot change who has access.
 *
 * The three tools that change who has access (page_role_assign, page_role_remove,
 * business_person_invite) refuse on their own unless an owner or admin approved that exact change
 * (access-change.ts), whatever access level the agent has. They are placed at Draft in
 * tool-kinds.ts so a Draft agent can call them with an approved object; Full gets no shortcut.
 *
 * Page info edit is not an access change. It is a plain write at Full.
 */

const PAGE_ROLE_TASKS = [
	'MANAGE',
	'CREATE_CONTENT',
	'MODERATE',
	'MESSAGING',
	'ADVERTISE',
	'ANALYZE',
	'MODERATE_COMMUNITY',
	'PAGES_MESSAGING',
	'PAGES_MESSAGING_SUBSCRIPTIONS',
	'READ_PAGE_MAILBOXES',
	'VIEW_MONETIZATION_INSIGHTS',
	'MANAGE_LEADS',
] as const

const BUSINESS_ROLES = [
	'ADMIN',
	'EMPLOYEE',
	'DEVELOPER',
	'FINANCE_EDITOR',
	'FINANCE_ANALYST',
] as const

/** The Page fields an agent may read and edit. Short on purpose: Meta drops Page fields between versions. */
const PAGE_INFO_FIELDS = ['about', 'description', 'phone', 'emails', 'website'] as const
const PAGE_READ_FIELDS = ['name', 'category', 'single_line_address', ...PAGE_INFO_FIELDS].join(',')

const ASSET_EDGES = {
	pages: 'owned_pages',
	instagram_accounts: 'instagram_business_accounts',
	whatsapp_accounts: 'owned_whatsapp_business_accounts',
} as const

const pageId = z
	.string()
	.trim()
	.regex(/^\d{5,25}$/, 'A Page id is a number')
	.describe('The Facebook Page id.')
const businessId = z
	.string()
	.trim()
	.regex(/^\d{5,25}$/, 'A business id is a number')
	.optional()
	.describe('The business portfolio id. Left out, it is looked up from the admin token.')
/** Required where an approval must name the portfolio: the invite is bound to it as the draft's asset. */
const requiredBusinessId = z
	.string()
	.trim()
	.regex(/^\d{5,25}$/, 'A business id is a number')
	.describe(
		'The business portfolio id the invite is for. It must be the asset on the approved draft.',
	)
const objectId = z
	.string()
	.uuid()
	.describe(
		'The approved meta_access_change task. An owner or admin must approve this exact change first.',
	)

/** A plain list answer: Meta's data array and whether there is a next page. Never raw paging links. */
const listOf = (res: {
	data?: unknown
	paging?: { next?: string; cursors?: { after?: string } }
}) => ({
	items: Array.isArray(res.data) ? res.data : [],
	has_more: Boolean(res.paging?.next),
	next_after: res.paging?.cursors?.after ?? null,
})

export function registerPeopleTools(server: McpServer, ctx: MetaMcpContext) {
	/** A Graph call on the admin token. Returns the data, or the outcome the tool should return. */
	async function admin<T>(
		input: Omit<GraphRequest, 'token' | 'appSecret' | 'fetchImpl'>,
		tokenOverride?: string,
	): Promise<{ ok: true; data: T } | { ok: false; outcome: MetaToolOutcome }> {
		const loaded = await metaToken(ctx, 'admin')
		if (!loaded.ok) return { ok: false, outcome: loaded.outcome }
		const res = await graphRequest<T>({
			...input,
			token: tokenOverride ?? loaded.token,
			appSecret: loaded.credentials.appSecret,
			fetchImpl: ctx.fetchImpl,
		})
		return res.ok ? { ok: true, data: res.data } : { ok: false, outcome: metaError(res.error) }
	}

	/** The business portfolio id: the one given, else the one the admin token belongs to. */
	async function resolveBusiness(
		given?: string,
	): Promise<{ ok: true; id: string } | { ok: false; outcome: MetaToolOutcome }> {
		if (given) return { ok: true, id: given }
		const me = await admin<{ business?: { id?: string } }>({
			path: 'me',
			query: { fields: 'business' },
		})
		if (!me.ok) return me
		const id = me.data.business?.id
		if (!id) {
			return {
				ok: false,
				outcome: refused(
					'BUSINESS_UNKNOWN',
					'Could not find the business portfolio for this token. Pass business_id (the number in Meta Business settings).',
				),
			}
		}
		return { ok: true, id }
	}

	/** A Page token from the admin token. Role and Page info changes need one from a person with MANAGE. */
	async function pageToken(
		page: string,
	): Promise<{ ok: true; token: string } | { ok: false; outcome: MetaToolOutcome }> {
		const res = await admin<{ access_token?: string }>({
			path: page,
			query: { fields: 'access_token' },
		})
		if (!res.ok) return res
		if (!res.data.access_token) {
			return {
				ok: false,
				outcome: refused(
					'NO_PAGE_ACCESS',
					'The admin system user has no access to this Page. A person must assign the Page to it in Meta Business settings.',
				),
			}
		}
		return { ok: true, token: res.data.access_token }
	}

	/**
	 * Runs one access change: check the approval, claim it, make the call, and only after Meta
	 * accepted it record the approval as used. The check comes first and never looks at the agent's
	 * level. The claim (access-claim.ts) is what stops two parallel calls using one approval.
	 */
	async function accessChange(
		tool: string,
		objectIdValue: string,
		change: AccessChange,
		call: () => Promise<MetaToolOutcome>,
		doneData: Record<string, unknown>,
	): Promise<MetaToolOutcome> {
		const check = await checkAccessChangeApproval(ctx.db, {
			workspaceId: ctx.workspaceId,
			objectId: objectIdValue,
			change,
		})
		if (!check.ok) return refused(`ACCESS_CHANGE_${check.reason}`, check.message)
		// Take the approval before Meta is asked, so two parallel calls cannot both go through.
		const ref = {
			workspaceId: ctx.workspaceId,
			actorId: ctx.actorId,
			object: check.object,
			approvalEventId: check.approvalId,
		}
		if (!(await claimAccessApproval(ctx.db, ref))) {
			return refused(
				'ACCESS_CHANGE_ALREADY_USED',
				'This approval is already in use or was used for a change. One approval covers one change. Nothing was changed.',
			)
		}
		// If the call throws, nobody knows whether Meta applied it: the claim stays, so a person
		// looks before the approval is reused.
		const outcome = await call()
		if (outcome.kind !== 'ok') {
			// Meta refused it or was never asked, so nothing changed and the approval stays usable.
			await releaseAccessApproval(ctx.db, ref)
		} else {
			await recordSendOutcome(ctx.db, {
				workspaceId: ctx.workspaceId,
				actorId: ctx.actorId,
				target: check.object,
				provider: 'meta',
				data: { tool, approval_id: check.approvalId, approved_by: check.approvedBy, ...doneData },
			})
		}
		return outcome
	}

	server.registerTool(
		'page_info_read',
		{
			description:
				'Read a Facebook Page: name, category, address, about, description, phone, emails and website. Read only.',
			inputSchema: { page_id: pageId },
			annotations: { readOnlyHint: true },
		},
		async ({ page_id }: { page_id: string }) =>
			runMetaTool(ctx, 'page_info_read', async () => {
				const res = await admin<Record<string, unknown>>({
					path: page_id,
					query: { fields: PAGE_READ_FIELDS },
				})
				return res.ok ? ok(res.data) : res.outcome
			}),
	)

	server.registerTool(
		'page_info_edit',
		{
			description: `Edit a Facebook Page's details (${PAGE_INFO_FIELDS.join(', ')}). Send only the fields to change. This changes what the public sees on the Page. Does not change who has access.`,
			inputSchema: {
				page_id: pageId,
				about: z.string().max(255).optional(),
				description: z.string().max(100_000).optional(),
				phone: z.string().max(50).optional(),
				emails: z.array(z.string().email()).max(5).optional(),
				website: z.string().url().optional(),
			},
			annotations: { destructiveHint: true },
		},
		async (
			input: { page_id: string } & Partial<Record<(typeof PAGE_INFO_FIELDS)[number], unknown>>,
		) =>
			runMetaTool(ctx, 'page_info_edit', async () => {
				const body: Record<string, unknown> = {}
				for (const field of PAGE_INFO_FIELDS)
					if (input[field] !== undefined) body[field] = input[field]
				if (Object.keys(body).length === 0) {
					return refused(
						'NOTHING_TO_CHANGE',
						`Send at least one of: ${PAGE_INFO_FIELDS.join(', ')}.`,
					)
				}
				const token = await pageToken(input.page_id)
				if (!token.ok) return token.outcome
				const res = await admin<{ success?: boolean }>(
					{ method: 'POST', path: input.page_id, body },
					token.token,
				)
				return res.ok
					? ok({ updated: Object.keys(body), success: res.data.success ?? true })
					: res.outcome
			}),
	)

	server.registerTool(
		'page_role_list',
		{
			description:
				'List who has a role on a Facebook Page and which tasks each person may do. Read only.',
			inputSchema: { page_id: pageId },
			annotations: { readOnlyHint: true },
		},
		async ({ page_id }: { page_id: string }) =>
			runMetaTool(ctx, 'page_role_list', async () => {
				const token = await pageToken(page_id)
				if (!token.ok) return token.outcome
				const res = await admin<Parameters<typeof listOf>[0]>(
					{ path: `${page_id}/assigned_users`, query: { fields: 'id,name,tasks' } },
					token.token,
				)
				return res.ok ? ok(listOf(res.data)) : res.outcome
			}),
	)

	server.registerTool(
		'business_people_list',
		{
			description: 'List the people in the business portfolio with their role. Read only.',
			inputSchema: { business_id: businessId, after: z.string().optional() },
			annotations: { readOnlyHint: true },
		},
		async ({ business_id, after }: { business_id?: string; after?: string }) =>
			runMetaTool(ctx, 'business_people_list', async () => {
				const biz = await resolveBusiness(business_id)
				if (!biz.ok) return biz.outcome
				const res = await admin<Parameters<typeof listOf>[0]>({
					path: `${biz.id}/business_users`,
					query: { fields: 'id,name,email,role', after },
				})
				return res.ok ? ok(listOf(res.data)) : res.outcome
			}),
	)

	server.registerTool(
		'business_assets_list',
		{
			description:
				'List what the business portfolio owns: pages, instagram_accounts or whatsapp_accounts. Read only.',
			inputSchema: {
				asset_type: z.enum(['pages', 'instagram_accounts', 'whatsapp_accounts']),
				business_id: businessId,
				after: z.string().optional(),
			},
			annotations: { readOnlyHint: true },
		},
		async ({
			asset_type,
			business_id,
			after,
		}: { asset_type: keyof typeof ASSET_EDGES; business_id?: string; after?: string }) =>
			runMetaTool(ctx, 'business_assets_list', async () => {
				const biz = await resolveBusiness(business_id)
				if (!biz.ok) return biz.outcome
				const res = await admin<Parameters<typeof listOf>[0]>({
					path: `${biz.id}/${ASSET_EDGES[asset_type]}`,
					query: { fields: 'id,name', after },
				})
				return res.ok ? ok(listOf(res.data)) : res.outcome
			}),
	)

	server.registerTool(
		'system_users_list',
		{
			description: 'List the system users of the business portfolio. Read only.',
			inputSchema: { business_id: businessId },
			annotations: { readOnlyHint: true },
		},
		async ({ business_id }: { business_id?: string }) =>
			runMetaTool(ctx, 'system_users_list', async () => {
				const biz = await resolveBusiness(business_id)
				if (!biz.ok) return biz.outcome
				const res = await admin<Parameters<typeof listOf>[0]>({
					path: `${biz.id}/system_users`,
					query: { fields: 'id,name,role' },
				})
				return res.ok ? ok(listOf(res.data)) : res.outcome
			}),
	)

	server.registerTool(
		'page_role_assign',
		{
			description:
				'Give a person or system user a role on a Facebook Page. Changes who has access, so it only runs for a change an owner or admin approved: save a task with metadata.kind meta_access_change (action page_role_assign, target the user id, role the tasks joined by commas, asset the Page id), get it approved, then pass its id as object_id.',
			inputSchema: {
				object_id: objectId,
				page_id: pageId,
				user: z.string().trim().min(1).describe('The business-scoped user id to give the role.'),
				tasks: z.array(z.enum(PAGE_ROLE_TASKS)).min(1).describe('The Page tasks to grant.'),
			},
			annotations: { destructiveHint: true },
		},
		async (input: { object_id: string; page_id: string; user: string; tasks: string[] }) =>
			runMetaTool(ctx, 'page_role_assign', () =>
				accessChange(
					'page_role_assign',
					input.object_id,
					{
						action: 'page_role_assign',
						target: input.user,
						role: input.tasks.join(','),
						asset: input.page_id,
					},
					async () => {
						const token = await pageToken(input.page_id)
						if (!token.ok) return token.outcome
						const res = await admin<{ success?: boolean }>(
							{
								method: 'POST',
								path: `${input.page_id}/assigned_users`,
								body: { user: input.user, tasks: input.tasks },
							},
							token.token,
						)
						return res.ok ? ok({ assigned: true, success: res.data.success ?? true }) : res.outcome
					},
					{ page_id: input.page_id, tasks: input.tasks },
				),
			),
	)

	server.registerTool(
		'page_role_remove',
		{
			description:
				'Take a person or system user off a Facebook Page. Changes who has access, so it only runs for a change an owner or admin approved: save a task with metadata.kind meta_access_change (action page_role_remove, target the user id, asset the Page id), get it approved, then pass its id as object_id.',
			inputSchema: { object_id: objectId, page_id: pageId, user: z.string().trim().min(1) },
			annotations: { destructiveHint: true },
		},
		async (input: { object_id: string; page_id: string; user: string }) =>
			runMetaTool(ctx, 'page_role_remove', () =>
				accessChange(
					'page_role_remove',
					input.object_id,
					{ action: 'page_role_remove', target: input.user, asset: input.page_id },
					async () => {
						const token = await pageToken(input.page_id)
						if (!token.ok) return token.outcome
						const res = await admin<{ success?: boolean }>(
							{
								method: 'DELETE',
								path: `${input.page_id}/assigned_users`,
								query: { user: input.user },
							},
							token.token,
						)
						return res.ok ? ok({ removed: true, success: res.data.success ?? true }) : res.outcome
					},
					{ page_id: input.page_id },
				),
			),
	)

	server.registerTool(
		'business_person_invite',
		{
			description:
				'Invite a person to the business portfolio by email with a role. Changes who has access, so it only runs for a change an owner or admin approved: save a task with metadata.kind meta_access_change (action business_person_invite, target the email, role the business role, asset the business id), get it approved, then pass its id as object_id.',
			inputSchema: {
				object_id: objectId,
				business_id: requiredBusinessId,
				email: z.string().email(),
				role: z.enum(BUSINESS_ROLES),
			},
			annotations: { destructiveHint: true },
		},
		async (input: { object_id: string; business_id: string; email: string; role: string }) =>
			runMetaTool(ctx, 'business_person_invite', () =>
				accessChange(
					'business_person_invite',
					input.object_id,
					{
						action: 'business_person_invite',
						target: input.email,
						role: input.role,
						asset: input.business_id,
					},
					async () => {
						const res = await admin<{ id?: string }>({
							method: 'POST',
							path: `${input.business_id}/business_users`,
							body: { email: input.email, role: input.role },
						})
						return res.ok ? ok({ invited: true, invitation_id: res.data.id ?? null }) : res.outcome
					},
					{ role: input.role, business_id: input.business_id },
				),
			),
	)
}
