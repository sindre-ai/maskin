import { relationships } from '@maskin/db/schema'
import { and, eq } from 'drizzle-orm'
import { buildCreateObjectBody, insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: objectsRoutes } = await import('../../routes/objects')
const { default: graphRoutes } = await import('../../routes/graph')
const { findSimilarItems, MAX_SIMILAR_ITEMS } = await import('../../lib/similar-items')

describe('Similar items on create', () => {
	let workspaceId: string
	let actorId: string

	beforeEach(async () => {
		actorId = getTestActorId()
		workspaceId = (await insertWorkspace(db, actorId)).id
	})

	const seed = (title: string, overrides: Record<string, unknown> = {}) =>
		insertObject(db, workspaceId, actorId, {
			type: 'task',
			status: 'todo',
			title,
			content: '',
			...overrides,
		})

	describe('findSimilarItems', () => {
		it('lists same-type items that share the title words, closest first', async () => {
			const exact = await seed('Post the launch update on LinkedIn')
			const partial = await seed('LinkedIn launch checklist')
			await seed('Fix the billing page')

			const found = await findSimilarItems(db, {
				workspaceId,
				type: 'task',
				title: 'Post the launch update on LinkedIn',
			})

			expect(found.map((f) => f.id)).toEqual([exact.id, partial.id])
			expect(found[0]).toEqual({ id: exact.id, title: exact.title, status: 'todo' })
		})

		it('counts the body toward the match, but needs a word in the title', async () => {
			const bodyHelps = await seed('Quarterly post', {
				content: 'Draft of the numbers for the board',
			})
			await seed('Unrelated title', { content: 'quarterly numbers post for the board' })

			const found = await findSimilarItems(db, {
				workspaceId,
				type: 'task',
				title: 'Quarterly numbers post',
			})

			// "numbers" is only in the body of the first item; the second has no word in its title.
			expect(found.map((f) => f.id)).toEqual([bodyHelps.id])
		})

		it('leaves out other types, archived items and other workspaces', async () => {
			await seed('Weekly sales report', { type: 'insight', status: 'new' })
			await seed('Weekly sales report', { status: 'archived' })
			const otherWorkspace = (await insertWorkspace(db, actorId)).id
			await insertObject(db, otherWorkspace, actorId, {
				type: 'task',
				status: 'todo',
				title: 'Weekly sales report',
			})
			const live = await seed('Weekly sales report draft')

			const found = await findSimilarItems(db, {
				workspaceId,
				type: 'task',
				title: 'Weekly sales report',
			})

			expect(found.map((f) => f.id)).toEqual([live.id])
		})

		it('needs two of the title words when the title has several', async () => {
			await seed('Invoice')
			const both = await seed('Send the invoice reminder')

			const found = await findSimilarItems(db, {
				workspaceId,
				type: 'task',
				title: 'Invoice reminder',
			})

			expect(found.map((f) => f.id)).toEqual([both.id])
		})

		it('lists at most five', async () => {
			for (let i = 0; i < MAX_SIMILAR_ITEMS + 3; i++) await seed(`Customer onboarding call ${i}`)

			const found = await findSimilarItems(db, {
				workspaceId,
				type: 'task',
				title: 'Customer onboarding call',
			})

			expect(found).toHaveLength(MAX_SIMILAR_ITEMS)
		})

		it('returns nothing for an empty or all-stopword title', async () => {
			await seed('Something here')
			expect(await findSimilarItems(db, { workspaceId, type: 'task', title: undefined })).toEqual(
				[],
			)
			expect(await findSimilarItems(db, { workspaceId, type: 'task', title: 'to be' })).toEqual([])
		})

		it('treats LIKE wildcards in the title as plain characters', async () => {
			await seed('Plain unrelated item')

			const found = await findSimilarItems(db, {
				workspaceId,
				type: 'task',
				title: '100% _ready_ plain',
			})

			expect(found).toEqual([])
		})
	})

	describe('POST /api/objects', () => {
		const create = (body: Record<string, unknown>) =>
			createIntegrationApp({ path: '/api/objects', module: objectsRoutes }).request(
				jsonRequest('POST', '/api/objects', buildCreateObjectBody(body), {
					'x-workspace-id': workspaceId,
				}),
			)

		it('answers with the closest items and still creates the object', async () => {
			const existing = await seed('Publish the pricing page update')

			const res = await create({ title: 'Publish pricing page update' })

			expect(res.status).toBe(201)
			const body = await res.json()
			expect(body.id).toBeDefined()
			expect(body.similar_items).toEqual([
				{ id: existing.id, title: existing.title, status: 'todo' },
			])
		})

		it('answers with an empty list when nothing is close', async () => {
			const res = await create({ title: 'Completely different subject' })

			expect(res.status).toBe(201)
			expect((await res.json()).similar_items).toEqual([])
		})

		it('does not list the item it just created', async () => {
			const first = await (await create({ title: 'Annual security review' })).json()
			expect(first.similar_items).toEqual([])

			const second = await (await create({ title: 'Annual security review' })).json()
			expect(second.similar_items.map((s: { id: string }) => s.id)).toEqual([first.id])
		})

		it('links the new object to the one it may repeat with a pending duplicates link', async () => {
			const existing = await seed('Publish the pricing page update')

			const res = await create({
				title: 'Publish pricing page update',
				possible_duplicate_of: existing.id,
			})

			expect(res.status).toBe(201)
			const created = await res.json()
			const [link] = await db
				.select()
				.from(relationships)
				.where(and(eq(relationships.sourceId, created.id), eq(relationships.type, 'duplicates')))
			expect(link).toMatchObject({
				sourceType: 'object',
				targetType: 'object',
				targetId: existing.id,
				metadata: { pending: true },
			})
		})

		it('refuses a possible duplicate of another type, creating nothing', async () => {
			const insight = await seed('Pricing page', { type: 'insight', status: 'new' })

			const res = await create({ title: 'Pricing page', possible_duplicate_of: insight.id })

			expect(res.status).toBe(400)
		})

		it('answers 404 for a possible duplicate that is not in the workspace', async () => {
			const otherWorkspace = (await insertWorkspace(db, actorId)).id
			const foreign = await insertObject(db, otherWorkspace, actorId, {
				type: 'task',
				status: 'todo',
				title: 'Pricing page',
			})

			const res = await create({ title: 'Pricing page', possible_duplicate_of: foreign.id })

			expect(res.status).toBe(404)
		})
	})

	describe('POST /api/graph', () => {
		const createGraph = (nodes: unknown[]) =>
			createIntegrationApp({ path: '/api/graph', module: graphRoutes }).request(
				jsonRequest('POST', '/api/graph', { nodes, edges: [] }, { 'x-workspace-id': workspaceId }),
			)

		it('answers each node with its own closest items', async () => {
			const task = await seed('Publish the pricing page update')

			const res = await createGraph([
				{ $id: 'a', type: 'task', status: 'todo', title: 'Publish pricing page update' },
				{ $id: 'b', type: 'task', status: 'todo', title: 'Something else entirely' },
			])

			expect(res.status).toBe(201)
			const { nodes } = await res.json()
			const byId = new Map(nodes.map((n: { $id: string }) => [n.$id, n]))
			expect((byId.get('a') as { similar_items: unknown[] }).similar_items).toEqual([
				{ id: task.id, title: task.title, status: 'todo' },
			])
			expect((byId.get('b') as { similar_items: unknown[] }).similar_items).toEqual([])
		})

		it('does not match a node against another node of the same call', async () => {
			const res = await createGraph([
				{ $id: 'a', type: 'task', status: 'todo', title: 'Monthly board update' },
				{ $id: 'b', type: 'task', status: 'todo', title: 'Monthly board update' },
			])

			expect(res.status).toBe(201)
			for (const node of (await res.json()).nodes) expect(node.similar_items).toEqual([])
		})

		it('adds a pending duplicates link for a node that names one', async () => {
			const existing = await seed('Publish the pricing page update')

			const res = await createGraph([
				{
					$id: 'a',
					type: 'task',
					status: 'todo',
					title: 'Publish pricing page update',
					possible_duplicate_of: existing.id,
				},
			])

			expect(res.status).toBe(201)
			const [node] = (await res.json()).nodes
			const [link] = await db
				.select()
				.from(relationships)
				.where(and(eq(relationships.sourceId, node.id), eq(relationships.type, 'duplicates')))
			expect(link).toMatchObject({ targetId: existing.id, metadata: { pending: true } })
		})

		it('writes nothing when a node names a possible duplicate of another type', async () => {
			const insight = await seed('Pricing page', { type: 'insight', status: 'new' })

			const res = await createGraph([
				{
					$id: 'a',
					type: 'task',
					status: 'todo',
					title: 'Pricing page',
					possible_duplicate_of: insight.id,
				},
			])

			expect(res.status).toBe(400)
		})
	})
})
