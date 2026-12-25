import { issueApiKey } from '@maskin/auth'
import type { Database } from '@maskin/db'
import { actors } from '@maskin/db/schema'
import type { StorageProvider } from '@maskin/storage'
import type { AgentStorageManager } from '../services/agent-storage'
import { createEmailOnPreferences } from '../services/email-preferences'
import type { SessionManager } from '../services/session-manager'
import { SeedAgentError, provisionWorkspace } from '../services/workspace-bootstrap'
import { type ProviderIdentity, linkIdentity } from './account-identities'
import { capturePosthogEvent } from './analytics/posthog'
import { logger } from './logger'
import { type SignInMethod, trackAuthCompleted } from './sign-in'
import { OwnershipCapExceededError } from './workspace-capacity'

export type IdentitySignUpResult =
	| {
			ok: true
			actor: typeof actors.$inferSelect
			key: string
			workspaceId: string | undefined
			workspaceProvisioningFailed: boolean
	  }
	/** The address was taken between the lookup and the insert. */
	| { ok: false; reason: 'email_taken' | 'identity_taken' }

function isEmailUniqueViolation(err: unknown): boolean {
	for (let cur: unknown = err; cur && typeof cur === 'object'; ) {
		const e = cur as { code?: string; cause?: unknown }
		if (e.code === '23505') return true
		cur = e.cause
	}
	return false
}

/**
 * Makes the account for a person who signed in with something other than a password: the person,
 * their primary key, their email settings, the identity row and their first workspace. Same steps
 * and same outcome as password sign-up (POST /api/actors), minus the password. The caller has
 * already resolved the identity to 'new_account', and passes the email only when the way in has
 * proved it (the emailed link has).
 */
export async function signUpWithIdentity(params: {
	db: Database
	agentStorage: AgentStorageManager | undefined
	storageProvider?: StorageProvider
	sessionManager: SessionManager | undefined
	name: string
	email: string
	identity: ProviderIdentity
	method: SignInMethod
	/** The client shows the card step after sign-up (same meaning as on POST /api/actors). */
	cardStep?: boolean
}): Promise<IdentitySignUpResult> {
	const { db, name, email, identity } = params

	let key = ''
	let actor: typeof actors.$inferSelect | undefined
	try {
		actor = await db.transaction(async (tx) => {
			const [inserted] = await tx.insert(actors).values({ type: 'human', name, email }).returning()
			if (!inserted) return undefined
			key = (await issueApiKey(tx, { actorId: inserted.id, kind: 'primary' })).key
			await createEmailOnPreferences(tx, inserted.id)
			return inserted
		})
	} catch (err) {
		if (isEmailUniqueViolation(err)) return { ok: false, reason: 'email_taken' }
		throw err
	}
	if (!actor) return { ok: false, reason: 'email_taken' }

	if (!(await linkIdentity(db, actor.id, identity))) {
		// Someone linked this identity first. The account just made has no other way in, so leave it
		// unused rather than hand out a key for a second route into the same person.
		logger.warn('Identity sign-up lost a race on the identity row', { actorId: actor.id })
		return { ok: false, reason: 'identity_taken' }
	}

	// Signup cannot fail from here: the account is committed and a retry would find it. A failed
	// workspace is reported, not thrown, as password sign-up does.
	let workspaceId: string | undefined
	let workspaceProvisioningFailed = false
	let atOwnershipCap = false
	try {
		const created = await provisionWorkspace({
			db,
			agentStorage: params.agentStorage,
			storageProvider: params.storageProvider,
			sessionManager: params.sessionManager,
			name: `${name}'s Workspace`,
			ownerActorId: actor.id,
			settings: { enabled_modules: ['work', 'crm', 'knowledge'] },
			awaitingCard: params.cardStep === true,
		})
		if (created) workspaceId = created.id
		else
			logger.error('identity sign-up workspace provisioning returned no row', { actorId: actor.id })
	} catch (err) {
		if (err instanceof OwnershipCapExceededError) {
			atOwnershipCap = true
		} else if (err instanceof SeedAgentError) {
			logger.error('identity sign-up workspace provisioning failed, default agent seed failed', {
				actorId: actor.id,
				agentId: err.agentId,
				errorClass: err.errorClass,
			})
		} else {
			logger.error('identity sign-up workspace provisioning failed', { actorId: actor.id, err })
		}
	}
	if (!workspaceId && !atOwnershipCap) workspaceProvisioningFailed = true

	trackAuthCompleted(actor.id, { kind: 'signup', method: params.method })
	if (workspaceId) {
		void capturePosthogEvent('workspace_member_joined', actor.id, {
			from_invite: false,
			workspace_id: workspaceId,
		})
	}
	return { ok: true, actor, key, workspaceId, workspaceProvisioningFailed }
}
