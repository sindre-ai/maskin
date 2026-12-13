import { describe, expect, it } from 'vitest'
import { RESEND_SEND_TOOLS } from '../../../lib/integrations/mcp-gateway'
import { classifyTool } from '../../../lib/integrations/tool-kinds'
import {
	NUMINA_DRAFT_TOOLS,
	NUMINA_READ_TOOLS,
	RESEND_DRAFT_TOOLS,
	RESEND_READ_TOOLS,
} from '../../../lib/integrations/tool-levels-resend-numina'

// A read name must not carry a word that changes something.
const CHANGES_SOMETHING =
	/(^|[_-])(create|update|delete|remove|send|add|publish|compose|set|cancel|reply|forward|verify|rotate|revoke|replay|share|connect|disconnect|duplicate|enable|submit|issue|reconcile|unlink|propose|resolve|convert|validate|pause|resume|archive|start|discard)([_-]|$)/

describe('Resend and Numina tool lists', () => {
	it.each([
		['resend', RESEND_READ_TOOLS, RESEND_DRAFT_TOOLS],
		['numina', NUMINA_READ_TOOLS, NUMINA_DRAFT_TOOLS],
	])('%s: a tool is never both read and draft', (_provider, read, draft) => {
		for (const name of draft) expect(read.has(name)).toBe(false)
	})

	it('read names carry no word that changes something', () => {
		for (const name of [...RESEND_READ_TOOLS, ...NUMINA_READ_TOOLS]) {
			expect(name, name).not.toMatch(CHANGES_SOMETHING)
		}
	})

	it('Resend: every send tool is in neither list, so it is full', () => {
		for (const name of [...RESEND_SEND_TOOLS, 'send-event']) {
			expect(RESEND_READ_TOOLS.has(name), name).toBe(false)
			expect(RESEND_DRAFT_TOOLS.has(name), name).toBe(false)
		}
	})

	it('Resend: removes, credentials and webhooks are in neither list', () => {
		const full = [
			'remove-contact',
			'remove-inbox-draft',
			'remove-segment',
			'remove-suppression',
			'cancel-email',
			'create-inbox',
			'create-domain',
			'create-api-key',
			'list-api-keys',
			'create-webhook',
			'get-webhook',
			'list-webhooks',
			'list-oauth-grants',
			'share-email',
			'manage-events',
		]
		for (const name of full) {
			expect(RESEND_READ_TOOLS.has(name), name).toBe(false)
			expect(RESEND_DRAFT_TOOLS.has(name), name).toBe(false)
		}
	})

	it('Resend: the tools agents call today that send nothing to a customer are draft', () => {
		for (const name of [
			'create-contact',
			'update-contact',
			'create-contact-property',
			'create-segment',
			'add-suppression',
			'create-template',
			'update-template',
			'publish-template',
			'create-broadcast',
			'update-broadcast',
			'create-file-upload',
			'create-inbox-draft',
			'update-inbox-draft',
			'compose-broadcast',
			'compose-template',
		]) {
			expect(RESEND_DRAFT_TOOLS.has(name), name).toBe(true)
		}
	})

	it('Numina: booking-side, delete and send tools are in neither list', () => {
		for (const name of [
			'delete_draft',
			'delete_invoice',
			'create_offer',
			'issue_offer',
			'set_offer_outcome',
			'create_subscription',
			'update_subscription',
			'resolve_review',
			'validate_migration',
			'start_migration',
			'discard_migration',
		]) {
			expect(NUMINA_READ_TOOLS.has(name), name).toBe(false)
			expect(NUMINA_DRAFT_TOOLS.has(name), name).toBe(false)
		}
	})

	describe('classifyTool', () => {
		it('a Resend read tool is a read, whatever the server hints', () => {
			expect(classifyTool('resend', 'get-contact')).toBe('read')
			expect(classifyTool('resend', 'list-inbox-threads')).toBe('read')
			expect(classifyTool('resend', 'search-inbox-threads', { readOnlyHint: false })).toBe('read')
		})

		it('a Resend tool that is not a read is a write, whatever the server hints', () => {
			expect(classifyTool('resend', 'send-email')).toBe('write')
			expect(classifyTool('resend', 'create-contact')).toBe('write')
			expect(classifyTool('resend', 'get-webhook', { readOnlyHint: true })).toBe('write')
			expect(classifyTool('resend', 'brand-new-tool', { readOnlyHint: true })).toBe('write')
		})

		it('a Numina read tool is a read and a draft or unknown tool is a write', () => {
			expect(classifyTool('numina', 'search_ledger_entries')).toBe('read')
			expect(classifyTool('numina', 'get_trial_balance')).toBe('read')
			expect(classifyTool('numina', 'create_draft')).toBe('write')
			expect(classifyTool('numina', 'delete_draft')).toBe('write')
			expect(classifyTool('numina', 'brand_new_tool', { readOnlyHint: true })).toBe('write')
		})
	})
})
