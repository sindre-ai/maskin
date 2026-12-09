import {
	type PublishSettings,
	type SignupSyncSettings,
	publishSettingsSchema,
	signupSyncSettingsSchema,
} from '@maskin/shared'
import { runPosthogSignupSyncHandler } from '../../handlers/posthog-signup-sync'
import { runPublishDuePostsHandler } from '../../handlers/publish-due-posts'
import type { HandlerResult } from '../../handlers/types'
import type { TriggerHandler, TriggerHandlerResult } from './types'

/**
 * The run record carries counts and one line. A handler that left work for a model hands the
 * session its own instructions (what is left and why), so the trigger's prompt only has to say
 * how to do that part.
 */
function toTriggerResult(result: HandlerResult): TriggerHandlerResult {
	return {
		summary: { status: result.status, text: result.summary, ...result.counts },
		...(result.session ? { sessionPrompt: result.session.prompt } : {}),
	}
}

/** Sign-ups from PostHog into contact fields and status. A model gets only what needs judgment. */
export const posthogSignupSync: TriggerHandler<SignupSyncSettings> = {
	name: 'posthog_signup_sync',
	settings: signupSyncSettingsSchema,
	async run({ db }, settings) {
		return toTriggerResult(await runPosthogSignupSyncHandler(db, settings))
	},
}

/** Posts the approved LinkedIn posts that are due. Fails closed, and leaves the rest to a model. */
export const publishDuePosts: TriggerHandler<PublishSettings> = {
	name: 'publish_due_posts',
	settings: publishSettingsSchema,
	async run({ db }, settings) {
		return toTriggerResult(await runPublishDuePostsHandler(db, settings))
	},
}
