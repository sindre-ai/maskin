import { describe, expect, it } from 'vitest'
import { savesOnlyDraft } from '../../../lib/integrations/tool-kinds'

describe('savesOnlyDraft', () => {
	it.each([
		['gmail', 'create_draft'],
		['resend', 'create-inbox-draft'],
		['resend', 'update-inbox-draft'],
		['numina', 'create_draft'],
		['numina', 'update_draft'],
	])('lets a pause through for %s %s', (provider, name) => {
		expect(savesOnlyDraft(provider, name)).toBe(true)
	})

	it.each([
		['slack', 'slack_send_message'],
		['slack', 'slack_update_message'],
		['linkedin-unipile', 'publish_post'],
		['linkedin-unipile', 'comment_on_post'],
		['linkedin-unipile', 'send_message'],
		['linkedin-unipile', 'send_connection_request'],
		['numina', 'create_invoice'],
		['resend', 'create-contact'],
		['resend', 'send-email'],
		['gmail', 'send_message'],
	])('holds %s %s while paused', (provider, name) => {
		expect(savesOnlyDraft(provider, name)).toBe(false)
	})

	it('matches exact names only, for any provider', () => {
		expect(savesOnlyDraft('gmail', 'create_draft_and_send')).toBe(false)
		expect(savesOnlyDraft('unknown', 'create_draft')).toBe(false)
		expect(savesOnlyDraft('constructor', 'create_draft')).toBe(false)
	})
})
