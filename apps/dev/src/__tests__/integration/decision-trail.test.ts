// The decision trail page and its export: the list, the preview, the hash that ties the file to the
// preview, and what the file may hold. See lib/decision-trail.ts.

import { OpenAPIHono } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
	ensureWorkspaceMember,
	insertActor,
	insertObject,
	insertRelationship,
	insertWorkspace,
} from '../factories'
import { jsonGet, jsonRequest } from '../helpers'
import { db, getTestActorId } from './global-setup'

const { captureMock } = vi.hoisted(() => ({ captureMock: vi.fn(async () => {}) }))
vi.mock('../../lib/analytics/posthog', () => ({ capturePosthogEvent: captureMock }))

const { default: trailRoutes } = await import('../../routes/decision-trail')

describe('decision trail', () => {
	let workspaceId: string
	let humanId: string
	let agentId: string

	beforeEach(async () => {
		captureMock.mockClear()
		humanId = getTestActorId()
		workspaceId = (await insertWorkspace(db, humanId)).id
		agentId = (await insertActor(db, { type: 'agent', name: 'Events Lead' })).id
		await ensureWorkspaceMember(db, workspaceId, agentId)
	})

	function appAs(actorId: string, actorType: string) {
		const app = new OpenAPIHono<{
			Variables: { db: Database; actorId: string; actorType: string }
		}>()
		app.use('*', async (c, next) => {
			c.set('db', db)
			c.set('actorId', actorId)
			c.set('actorType', actorType)
			await next()
		})
		app.route('/api/decision-trail', trailRoutes)
		return app
	}

	const asPerson = () => appAs(humanId, 'human')
	const headers = () => ({ 'X-Workspace-Id': workspaceId })

	const decision = (metadata: Record<string, unknown>, title = 'Use the short title') =>
		insertObject(db, workspaceId, humanId, {
			type: 'decision',
			title,
			status: 'decided',
			metadata: { decider: humanId, ...metadata },
		})

	const exportBody = (extra: Record<string, unknown> = {}) => ({
		format: 'markdown',
		include_free_text: false,
		...extra,
	})

	it('lists decisions newest first with decider, source, self-reported flag and links by type and id', async () => {
		const older = await decision({ source: 'card_answer', outcome: 'good' }, 'Older call')
		const newer = await decision({ source: 'agent_reported', decider: agentId }, 'Newer call')
		const task = await insertObject(db, workspaceId, humanId, {
			type: 'task',
			title: 'Send the offer to Acme Corp',
		})
		await insertRelationship(db, humanId, {
			sourceType: 'object',
			sourceId: older.id,
			targetType: 'object',
			targetId: task.id,
			type: 'informs',
		})

		const res = await asPerson().request(jsonGet('/api/decision-trail', headers()))
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.items.map((r: { id: string }) => r.id)).toEqual([newer.id, older.id])
		expect(body.total).toBe(2)
		expect(body.note).toContain('not an audit trail')

		const [first, second] = body.items
		expect(first).toMatchObject({
			source: 'agent_reported',
			selfReported: true,
			deciderName: 'Events Lead',
			deciderType: 'agent',
		})
		expect(second).toMatchObject({ source: 'card_answer', selfReported: false, outcome: 'good' })
		expect(second.links).toEqual([{ type: 'task', id: task.id }])
		// A linked item never carries its title.
		expect(JSON.stringify(second.links)).not.toContain('Acme')
	})

	it('shows a Protokol record still at review due as asked in Protokol', async () => {
		await insertObject(db, workspaceId, humanId, {
			type: 'decision',
			title: 'Pick a supplier',
			status: 'review due',
			metadata: { source: 'protokol', decider: humanId, colour: 'amber' },
		})
		const body = await (await asPerson().request(jsonGet('/api/decision-trail', headers()))).json()
		expect(body.items[0]).toMatchObject({
			source: 'protokol',
			selfReported: true,
			askedInProtokol: true,
			colour: 'amber',
		})
	})

	describe('Protokol decision pages', () => {
		const page = (metadata: Record<string, unknown>, title = 'Cancel the old supplier') =>
			insertObject(db, workspaceId, humanId, {
				type: 'knowledge',
				title,
				status: 'draft',
				metadata: { doc_type: 'decision_record', ...metadata },
			})

		it('lists one row of each source: card answer, action, agent reported and a Protokol page', async () => {
			await decision({ source: 'card_answer' }, 'Card call')
			await decision({ source: 'action' }, 'Action call')
			await decision({ source: 'agent_reported', decider: agentId }, 'Agent call')
			const protokol = await page({
				source: 'protokol',
				decider: humanId,
				decider_type: 'human',
				colour: 'red',
				rated: true,
				decision_status: 'checked',
				outcome: 'mixed',
				review_date: '2027-02-01',
				factor_risk: 'high',
				factor_money: 'medium',
				factor_people_affected: 'low',
				factor_impact: 'high',
				factor_hard_to_undo: 'high',
			})
			const task = await insertObject(db, workspaceId, humanId, {
				type: 'task',
				title: 'Tell the old supplier',
			})
			await insertRelationship(db, humanId, {
				sourceType: 'object',
				sourceId: protokol.id,
				targetType: 'object',
				targetId: task.id,
				type: 'informs',
			})

			const body = await (
				await asPerson().request(jsonGet('/api/decision-trail', headers()))
			).json()
			expect(body.total).toBe(4)
			const bySource = Object.fromEntries(
				body.items.map((r: { source: string }) => [r.source, r]),
			) as Record<string, Record<string, unknown>>
			expect(Object.keys(bySource).sort()).toEqual([
				'action',
				'agent_reported',
				'card_answer',
				'protokol',
			])
			expect(bySource.card_answer.selfReported).toBe(false)
			expect(bySource.action.selfReported).toBe(false)
			expect(bySource.agent_reported.selfReported).toBe(true)
			expect(bySource.protokol).toMatchObject({
				id: protokol.id,
				selfReported: true,
				status: 'checked',
				colour: 'red',
				outcome: 'mixed',
				reviewDate: '2027-02-01',
				factors: 'high,medium,low,high,high',
				deciderName: expect.any(String),
				deciderType: 'human',
				links: [{ type: 'task', id: task.id }],
			})
		})

		it('counts every page as self-reported Protokol, whatever its own source says', async () => {
			await page({ source: 'card_answer' })
			const body = await (
				await asPerson().request(jsonGet('/api/decision-trail', headers()))
			).json()
			expect(body.items[0]).toMatchObject({ source: 'protokol', selfReported: true })
		})

		it('lists only pages of the decision_record doc type, in this workspace', async () => {
			await insertObject(db, workspaceId, humanId, {
				type: 'knowledge',
				title: 'A plain note',
				metadata: { doc_type: 'note' },
			})
			const other = (await insertWorkspace(db, humanId)).id
			await insertObject(db, other, humanId, {
				type: 'knowledge',
				title: 'Elsewhere',
				metadata: { doc_type: 'decision_record' },
			})
			const mine = await page({})
			const body = await (
				await asPerson().request(jsonGet('/api/decision-trail', headers()))
			).json()
			expect(body.items.map((r: { id: string }) => r.id)).toEqual([mine.id])
			expect(body.total).toBe(1)
		})

		it('leaves a page with a review date in the past as decided, never as a review ask', async () => {
			await page({ review_date: '2020-01-01', decision_status: 'decided' })
			const body = await (
				await asPerson().request(jsonGet('/api/decision-trail', headers()))
			).json()
			expect(body.items[0]).toMatchObject({
				status: 'decided',
				askedInProtokol: false,
				reviewDate: '2020-01-01',
			})
		})

		it('exports pages under the same rules: no titles, no body, no free-text decider, preview first', async () => {
			const record = await page(
				{ colour: 'amber', decider: 'Jane Doe from Acme', allowed_by: 'Sebastian said yes' },
				'Cancel Acme Corp supplier',
			)
			const task = await insertObject(db, workspaceId, humanId, {
				type: 'task',
				title: 'Mail Jane Doe',
			})
			await insertRelationship(db, humanId, {
				sourceType: 'object',
				sourceId: record.id,
				targetType: 'object',
				targetId: task.id,
				type: 'informs',
			})
			const plain = await (
				await asPerson().request(
					jsonRequest('POST', '/api/decision-trail/export', exportBody(), headers()),
				)
			).json()
			expect(plain.preview).toContain('protokol (self-reported)')
			expect(plain.preview).toContain('amber')
			expect(plain.preview).toContain(`task:${task.id}`)
			for (const secret of ['Acme', 'Jane Doe', 'Sebastian said yes']) {
				expect(plain.preview).not.toContain(secret)
			}
			const withText = await (
				await asPerson().request(
					jsonRequest(
						'POST',
						'/api/decision-trail/export',
						exportBody({ include_free_text: true }),
						headers(),
					),
				)
			).json()
			expect(withText.preview).toContain('Cancel Acme Corp supplier')
			expect(withText.preview).not.toContain('Jane Doe')
			expect(withText.preview).not.toContain('Mail Jane')
		})
	})

	it('pages the list with a cursor and keeps other workspaces out', async () => {
		for (let i = 0; i < 3; i++) await decision({ source: 'card_answer' }, `Call ${i}`)
		const other = (await insertWorkspace(db, humanId)).id
		await insertObject(db, other, humanId, { type: 'decision', title: 'Elsewhere' })

		const first = await (
			await asPerson().request(jsonGet('/api/decision-trail?limit=2', headers()))
		).json()
		expect(first.items).toHaveLength(2)
		expect(first.next_cursor).toBeTruthy()
		const second = await (
			await asPerson().request(
				jsonGet(
					`/api/decision-trail?limit=2&cursor=${encodeURIComponent(first.next_cursor)}`,
					headers(),
				),
			)
		).json()
		expect(second.items).toHaveLength(1)
		expect(second.next_cursor).toBeNull()
		const titles = [...first.items, ...second.items].map((r: { title: string }) => r.title)
		expect(titles).not.toContain('Elsewhere')
		expect(new Set(titles).size).toBe(3)
	})

	it('a preview makes no file and records no event', async () => {
		await decision({ source: 'card_answer' })
		const res = await asPerson().request(
			jsonRequest('POST', '/api/decision-trail/export', exportBody(), headers()),
		)
		expect(res.status).toBe(200)
		const body = await res.json()
		expect(body.preview).toContain('# Decision record')
		expect(body.preview).toContain('not an audit trail')
		expect(body.confirm_hash).toMatch(/^[0-9a-f]{64}$/)
		expect(body.content).toBeUndefined()
		expect(captureMock).not.toHaveBeenCalled()
	})

	it('leaves free text and titles out unless the person turns it on, and the preview matches the file', async () => {
		const record = await decision(
			{
				source: 'card_answer',
				what: 'Chose the Acme offer',
				assumptions: 'They pay on time',
				reversal_criteria: 'No reply in a week',
				allowed_by: 'A person tapped an option on the card',
			},
			'Offer to Acme Corp',
		)
		const task = await insertObject(db, workspaceId, humanId, {
			type: 'task',
			title: 'Mail Jane Doe',
		})
		await insertRelationship(db, humanId, {
			sourceType: 'object',
			sourceId: record.id,
			targetType: 'object',
			targetId: task.id,
			type: 'informs',
		})

		const plainPreview = await (
			await asPerson().request(
				jsonRequest('POST', '/api/decision-trail/export', exportBody(), headers()),
			)
		).json()
		for (const secret of ['Acme', 'pay on time', 'No reply', 'Jane Doe', 'tapped an option']) {
			expect(plainPreview.preview).not.toContain(secret)
		}
		expect(plainPreview.preview).toContain(`task:${task.id}`)

		const withText = await (
			await asPerson().request(
				jsonRequest(
					'POST',
					'/api/decision-trail/export',
					exportBody({ include_free_text: true }),
					headers(),
				),
			)
		).json()
		expect(withText.preview).toContain('Chose the Acme offer')
		expect(withText.preview).toContain('They pay on time')
		// A linked task's title is never in the file, with or without free text.
		expect(withText.preview).not.toContain('Jane Doe')

		const file = await (
			await asPerson().request(
				jsonRequest(
					'POST',
					'/api/decision-trail/export',
					exportBody({ include_free_text: true, confirm_hash: withText.confirm_hash }),
					headers(),
				),
			)
		).json()
		expect(file.content).toBe(withText.preview)
		expect(file.filename).toBe('decision-record.md')
		expect(file.row_count).toBe(1)
	})

	it('makes the CSV with a header, quotes, and a guard against formulas', async () => {
		await decision({ source: 'card_answer', what: '=HYPERLINK("x"), "quoted"' })
		const preview = await (
			await asPerson().request(
				jsonRequest(
					'POST',
					'/api/decision-trail/export',
					exportBody({ format: 'csv', include_free_text: true }),
					headers(),
				),
			)
		).json()
		const [header, row] = preview.preview.split('\n')
		expect(header).toBe(
			'id,date,status,source,decider,outcome,review_date,colour,factors,linked,what,assumptions,reversal_criteria,allowed_by',
		)
		expect(row).toContain(`"'=HYPERLINK(""x""), ""quoted"""`)
		expect(preview.filename).toBe('decision-record.csv')
	})

	it('marks self-reported records in the file', async () => {
		await decision({ source: 'agent_reported', decider: agentId })
		const preview = await (
			await asPerson().request(
				jsonRequest('POST', '/api/decision-trail/export', exportBody(), headers()),
			)
		).json()
		expect(preview.preview).toContain('agent_reported (self-reported)')
		expect(preview.preview).toContain('Events Lead (agent)')
	})

	it('makes the file only for the previewed text, then records one export event with counts only', async () => {
		await decision({ source: 'card_answer', what: 'Secret plan' })
		const preview = await (
			await asPerson().request(
				jsonRequest('POST', '/api/decision-trail/export', exportBody(), headers()),
			)
		).json()
		// A decision made after the preview changes the text, so the old hash is refused.
		await decision({ source: 'card_answer' }, 'A second call')
		const stale = await asPerson().request(
			jsonRequest(
				'POST',
				'/api/decision-trail/export',
				exportBody({ confirm_hash: preview.confirm_hash }),
				headers(),
			),
		)
		expect(stale.status).toBe(409)
		expect(captureMock).not.toHaveBeenCalled()

		const fresh = await (
			await asPerson().request(
				jsonRequest('POST', '/api/decision-trail/export', exportBody(), headers()),
			)
		).json()
		const made = await asPerson().request(
			jsonRequest(
				'POST',
				'/api/decision-trail/export',
				exportBody({ confirm_hash: fresh.confirm_hash }),
				headers(),
			),
		)
		expect(made.status).toBe(200)
		expect(captureMock).toHaveBeenCalledTimes(1)
		expect(captureMock).toHaveBeenCalledWith('decision_trail_exported', humanId, {
			workspace_id: workspaceId,
			format: 'markdown',
			include_free_text: false,
			row_count: 2,
		})
	})

	it('refuses an agent and a malformed hash', async () => {
		const asAgent = await appAs(agentId, 'agent').request(
			jsonRequest('POST', '/api/decision-trail/export', exportBody(), headers()),
		)
		expect(asAgent.status).toBe(403)
		const bad = await asPerson().request(
			jsonRequest(
				'POST',
				'/api/decision-trail/export',
				exportBody({ confirm_hash: 'nope' }),
				headers(),
			),
		)
		expect(bad.status).toBe(400)
	})
})
