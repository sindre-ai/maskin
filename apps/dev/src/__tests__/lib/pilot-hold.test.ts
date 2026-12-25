import {
	PILOT_HELD_MASKIN_TOOLS,
	isPilotHeldIntegrationTool,
	isPilotHeldMaskinTool,
	validateDecisionProse,
} from '@maskin/shared'
import { describe, expect, it } from 'vitest'
import { answerOf, buildGateCard, callHash } from '../../lib/pilot-hold'

describe('callHash', () => {
	it('is the same for the same tool and arguments, whatever the key order', () => {
		expect(callHash('delete_object', { id: 'a', force: true })).toBe(
			callHash('delete_object', { force: true, id: 'a' }),
		)
	})

	it('differs when the tool or one argument differs', () => {
		const base = callHash('delete_object', { id: 'a' })
		expect(callHash('delete_file', { id: 'a' })).not.toBe(base)
		expect(callHash('delete_object', { id: 'b' })).not.toBe(base)
	})
})

describe('answerOf', () => {
	it('reads the two buttons and nothing else', () => {
		expect(answerOf('Approve')).toBe('approve')
		expect(answerOf(' Reject ')).toBe('reject')
		expect(answerOf('yes please')).toBeNull()
	})
})

describe('buildGateCard', () => {
	it('follows the decision card house style, so it renders like any other card', () => {
		const card = buildGateCard({
			agentName: 'Site editor',
			flowTitle: 'Weekly site update',
			tool: 'delete_object',
		})
		expect(validateDecisionProse(card.decision, new Date(), { allowNoRecommended: true })).toEqual(
			[],
		)
		expect(card.content).toContain('This flow is in pilot, so sends wait for a person')
	})

	it('recommends neither button, and an agent-written card still has to', () => {
		const card = buildGateCard({
			agentName: 'Site editor',
			flowTitle: 'Weekly site update',
			tool: 'send_email',
		})
		expect(card.decision.options.map((option) => option.recommended)).toEqual([
			undefined,
			undefined,
		])
		expect(card.decision.options.find((option) => option.label === 'Approve')?.destructive).toBe(
			true,
		)
		expect(card.decision.options.map((option) => option.label)).toContain('Reject')
		// The shared rule is unchanged for cards agents write.
		expect(validateDecisionProse(card.decision).map((v) => v.path)).toEqual(['options'])
	})

	it('lists the call arguments on the card when it is given them', () => {
		const card = buildGateCard({
			agentName: 'Site editor',
			flowTitle: 'Weekly site update',
			tool: 'delete_object',
			argLines: ['id: 7c1', 'force: true'],
		})
		expect(card.content).toContain('The call:\n- id: 7c1\n- force: true')
	})

	it('lists what was checked above the call, and the card keeps its two buttons', () => {
		const card = buildGateCard({
			agentName: 'Bookkeeper',
			flowTitle: 'Bookkeeping',
			tool: 'BookVoucher',
			step: 'rule',
			argLines: ['voucherGuid: a4cf2618'],
			checkLines: ['Date: 2026-07-08', 'Checked: Receipt: a file is attached to the voucher.'],
		})
		const content = card.content
		expect(content).toContain(
			'What was checked first:\n- Date: 2026-07-08\n- Checked: Receipt: a file is attached to the voucher.',
		)
		expect(content.indexOf('What was checked first:')).toBeLessThan(content.indexOf('The call:'))
		expect(card.decision.options.map((option) => option.label)).toEqual(['Approve', 'Reject'])
	})

	it('has no checked block when nothing was checked', () => {
		const card = buildGateCard({
			agentName: 'Bookkeeper',
			flowTitle: 'Bookkeeping',
			tool: 'BookVoucher',
			step: 'rule',
			checkLines: [],
		})
		expect(card.content).not.toContain('What was checked first')
	})

	it('leaves the call block out when there are no arguments', () => {
		const card = buildGateCard({
			agentName: 'Site editor',
			flowTitle: 'Weekly site update',
			tool: 'delete_object',
			argLines: [],
		})
		expect(card.content).not.toContain('The call:')
	})

	it('builds a rule card for a call outside a flow, in the house style, with the arguments', () => {
		const card = buildGateCard({
			agentName: 'Site editor',
			flowTitle: 'Fix the footer',
			tool: 'github__create_issue',
			step: 'rule',
			argLines: ['title: Footer overlaps'],
		})
		expect(validateDecisionProse(card.decision, new Date(), { allowNoRecommended: true })).toEqual(
			[],
		)
		expect(card.content).toContain('A rule in this workspace asks')
		expect(card.content).toContain('- title: Footer overlaps')
		expect(card.content).not.toContain('pilot')
		expect(card.decision.options.map((o) => o.label)).toEqual(['Approve', 'Reject'])
	})

	it('says how to stop being asked, with a link to the flow when there is one', () => {
		const line =
			'New flows ask before anything leaves the company. Move the flow to live to stop asking.'
		const linked = buildGateCard({
			agentName: 'Site editor',
			flowTitle: 'Weekly site update',
			tool: 'send_email',
			flowUrl: 'https://app.example.com/ws/objects/flow-1',
		})
		expect(linked.content).toContain(line)
		expect(linked.content).toContain(
			'[Weekly site update](https://app.example.com/ws/objects/flow-1)',
		)
		const unlinked = buildGateCard({
			agentName: 'Site editor',
			flowTitle: 'Weekly site update',
			tool: 'send_email',
		})
		expect(unlinked.content).toContain(line)
		expect(unlinked.content).toContain('Flow: Weekly site update')
	})
})

describe('what pilot holds', () => {
	it('holds the five Maskin tools that leave the company or cannot be undone', () => {
		expect([...PILOT_HELD_MASKIN_TOOLS].sort()).toEqual([
			'delete_file',
			'delete_loop',
			'delete_object',
			'delete_trigger',
			'fork_loop',
		])
	})

	it('leaves a notification alone, so a held send cannot outrank the item it raises', () => {
		expect(isPilotHeldMaskinTool('create_notification', true)).toBe(false)
	})

	it('holds a tool nobody classified, and leaves a classified inside write alone', () => {
		expect(isPilotHeldMaskinTool('some_extension_tool', false)).toBe(true)
		expect(isPilotHeldMaskinTool('create_comment', true)).toBe(false)
		expect(isPilotHeldMaskinTool('delete_object', true)).toBe(true)
	})

	it('holds integration writes, but not reads or the providers that hold sends themselves', () => {
		expect(isPilotHeldIntegrationTool('google-drive', 'write')).toBe(true)
		expect(isPilotHeldIntegrationTool('github', 'write')).toBe(true)
		expect(isPilotHeldIntegrationTool('google-drive', 'read')).toBe(false)
		for (const own of ['slack', 'linkedin-unipile', 'gmail', 'resend']) {
			expect(isPilotHeldIntegrationTool(own, 'write')).toBe(false)
		}
	})
})
