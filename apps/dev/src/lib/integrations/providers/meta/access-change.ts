import type { Database } from '@maskin/db'
import { objects } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { findCurrentApproval, hasDelivered } from '../../../object-delivery'
import { buildObjectPreview } from '../../../object-preview'
import { isWorkspaceHumanAdminOrOwner } from '../../../workspace-auth'

/**
 * The always-ask rule for anything that changes who has access to our Pages and business account
 * (page roles, business people, assets, system users). Tech spec decision 5.
 *
 * The send gate alone cannot do this: it lets Draft send what a person approved and lets Full
 * send as given. So every access-change tool calls this check itself, and it does not look at the
 * agent's level at all. An agent on Full is refused exactly like one on Draft.
 *
 * A change is allowed only when all of these hold:
 *  - the object is a meta_access_change draft in this workspace (the approval form),
 *  - it is complete and a person approved exactly this content (an edit withdraws the approval),
 *  - that person is a human workspace owner or admin (an agent's approval never counts),
 *  - the change the tool was asked to make is the change the object names, field for field,
 *  - it has not been used already: one approval, one change.
 */
export const ACCESS_CHANGE_KIND = 'meta_access_change'

/** The fields that name a change. They are on the approval card, so the approval covers them. */
export interface AccessChange {
	/** What is done: page_role_assign, page_role_remove, business_person_invite, and so on. */
	action: string
	/** Who or what it is done to: a person's name or email, or an asset id. */
	target: string
	/** The role or task being granted or removed, when the action has one. */
	role?: string
	/** The Page or asset it applies to, when the action has one. */
	asset?: string
}

export type AccessChangeCheck =
	| {
			ok: true
			approvalId: number
			approvedBy: string
			object: { id: string; type: string; status: string }
	  }
	| { ok: false; reason: AccessChangeRefusal; message: string }

export type AccessChangeRefusal =
	| 'NO_OBJECT'
	| 'WRONG_KIND'
	| 'INCOMPLETE'
	| 'NOT_APPROVED'
	| 'APPROVER_NOT_ADMIN'
	| 'CHANGE_MISMATCH'
	| 'ALREADY_USED'

const norm = (v: string | undefined | null) => (v ?? '').trim().toLowerCase()
/** A role field may hold several tasks (MANAGE, MODERATE): same set in any order and separator is the same role. */
const normRole = (v: string | undefined | null) =>
	(v ?? '')
		.toLowerCase()
		.split(/[\s,]+/)
		.filter(Boolean)
		.sort()
		.join(',')

const HOWTO =
	'Save the change as a task with metadata.kind meta_access_change (fields action, target, role, asset; the text says it in plain words). An owner or admin approves it from its card or says yes in the chat. Then call the tool again with that object_id.'

const refuse = (reason: AccessChangeRefusal, message: string): AccessChangeCheck => ({
	ok: false,
	reason,
	message: `${message} ${HOWTO}`,
})

export async function checkAccessChangeApproval(
	db: Database,
	params: { workspaceId: string; objectId: string; change: AccessChange },
): Promise<AccessChangeCheck> {
	const { workspaceId, objectId, change } = params
	const [object] = await db
		.select()
		.from(objects)
		.where(and(eq(objects.id, objectId), eq(objects.workspaceId, workspaceId)))
		.limit(1)
	if (!object)
		return refuse('NO_OBJECT', 'That object does not exist in this workspace. Nothing was changed.')

	const preview = buildObjectPreview(object)
	if (preview?.kind !== ACCESS_CHANGE_KIND) {
		return refuse('WRONG_KIND', 'That object is not an access change draft. Nothing was changed.')
	}
	if (preview.missing.length > 0) {
		return refuse(
			'INCOMPLETE',
			`The access change draft is not complete. Missing: ${preview.missing.join(', ')}. Nothing was changed.`,
		)
	}

	const approval = await findCurrentApproval(db, workspaceId, object.id, preview.content_hash)
	if (!approval) {
		return refuse(
			'NOT_APPROVED',
			'No person has approved this exact change. A change to who has access always needs a named owner or admin, whatever your access level is. Nothing was changed.',
		)
	}
	if (
		!approval.actorId ||
		!(await isWorkspaceHumanAdminOrOwner(db, approval.actorId, workspaceId))
	) {
		return refuse(
			'APPROVER_NOT_ADMIN',
			'The approval on this change is not from a workspace owner or admin. Only they can approve a change to who has access. Nothing was changed.',
		)
	}

	// The object says what was approved; the call must ask for exactly that and nothing else.
	const metadata = (object.metadata ?? {}) as Record<string, unknown>
	const filed = (key: keyof AccessChange) =>
		typeof metadata[key] === 'string' ? (metadata[key] as string) : ''
	const same =
		norm(filed('action')) === norm(change.action) &&
		norm(filed('target')) === norm(change.target) &&
		normRole(filed('role')) === normRole(change.role) &&
		norm(filed('asset')) === norm(change.asset)
	if (!same) {
		return refuse(
			'CHANGE_MISMATCH',
			'The change you asked for is not the one the person approved (action, target, role and asset must match the draft). Nothing was changed.',
		)
	}

	if (await hasDelivered(db, workspaceId, object.id)) {
		return refuse(
			'ALREADY_USED',
			'This approval was already used for a change. One approval covers one change. Nothing was changed.',
		)
	}

	return {
		ok: true,
		approvalId: approval.id,
		approvedBy: approval.actorId,
		object: { id: object.id, type: object.type, status: object.status },
	}
}
