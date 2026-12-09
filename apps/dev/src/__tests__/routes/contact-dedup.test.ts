import { contactLinkedinSlug } from '../../lib/contact-dedup'
import { buildObject, buildWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { createTestApp } from '../setup'

const { default: objectsRoutes } = await import('../../routes/objects')
const { default: graphRoutes } = await import('../../routes/graph')

const wsId = '00000000-0000-0000-0000-000000000001'

function buildCrmWorkspace() {
	return buildWorkspace({
		id: wsId,
		settings: {
			enabled_modules: ['work'],
			display_names: { contact: 'Contact' },
			// getAllValidTypes() merges Object.keys(settings.statuses) with module types.
			statuses: { contact: ['new_lead', 'archived'] },
			field_definitions: {},
			relationship_types: ['relates_to'],
		},
	})
}

const existing = { id: 'c0ffee00-0000-4000-8000-000000000001', title: 'Jane Doe' }

function contactBody(metadata?: Record<string, unknown>, title = 'Jane Doe') {
	return { type: 'contact', title, status: 'new_lead', ...(metadata && { metadata }) }
}

describe('contactLinkedinSlug', () => {
	it.each([
		'https://www.linkedin.com/in/Jane-Doe/',
		'https://linkedin.com/in/jane-doe?utm_source=x',
		'http://LINKEDIN.com/in/jane-doe/#about',
		'linkedin.com/in/jane-doe',
	])('reads the same slug from %s', (url) => {
		expect(contactLinkedinSlug({ linkedin_url: url })).toBe('jane-doe')
	})

	it('does not treat a longer slug as the same profile', () => {
		expect(contactLinkedinSlug({ linkedin_url: 'https://linkedin.com/in/martin' })).not.toBe(
			contactLinkedinSlug({ linkedin_url: 'https://linkedin.com/in/martin-emil-55a6655' }),
		)
	})

	it.each([
		undefined,
		null,
		{},
		{ linkedin_url: '' },
		{ linkedin_url: 42 },
		{ linkedin_url: 'https://example.com/jane' },
	])('returns null when there is no usable profile url (%j)', (metadata) => {
		expect(contactLinkedinSlug(metadata)).toBeNull()
	})
})

describe('POST /api/objects: contact duplicates', () => {
	it('returns 409 naming the existing contact when the LinkedIn profile matches', async () => {
		const { app, mockResults, calls } = createTestApp(objectsRoutes, '/api/objects')
		// workspace lookup, then the contact lookup
		mockResults.selectQueue = [
			[buildCrmWorkspace()],
			[{ ...existing, url: 'https://www.linkedin.com/in/Jane-Doe/?utm=1' }],
		]

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/objects',
				contactBody({ linkedin_url: 'https://linkedin.com/in/jane-doe' }),
				{ 'x-workspace-id': wsId },
			),
		)

		expect(res.status).toBe(409)
		const body = await res.json()
		expect(body.error.code).toBe('CONFLICT')
		expect(body.error.message).toContain(existing.title)
		expect(body.error.message).toContain(existing.id)
		expect(body.error.suggestion).toContain(`/api/objects/${existing.id}`)
		expect(body.error.suggestion).toContain('duplicates')
		expect(calls.inserts).toHaveLength(0)
	})

	it('creates the contact when the only candidate has a longer slug', async () => {
		const created = buildObject({ workspaceId: wsId, type: 'contact', status: 'new_lead' })
		const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
		mockResults.selectQueue = [
			[buildCrmWorkspace()],
			[{ ...existing, url: 'https://linkedin.com/in/jane-doe-55a6655' }],
		]
		mockResults.insert = [created]

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/objects',
				contactBody({ linkedin_url: 'https://linkedin.com/in/jane-doe' }),
				{ 'x-workspace-id': wsId },
			),
		)

		expect(res.status).toBe(201)
	})

	it('creates a contact that has no linkedin_url without looking anything up', async () => {
		const created = buildObject({ workspaceId: wsId, type: 'contact', status: 'new_lead' })
		const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
		// If a lookup ran it would consume this row and answer 409.
		mockResults.selectQueue = [[buildCrmWorkspace()], [{ ...existing, url: 'https://x/in/jane' }]]
		mockResults.insert = [created]

		const res = await app.request(
			jsonRequest('POST', '/api/objects', contactBody({ company: 'Acme' }), {
				'x-workspace-id': wsId,
			}),
		)

		expect(res.status).toBe(201)
	})

	it('creates a same-name contact whose LinkedIn profile nobody has', async () => {
		const created = buildObject({ workspaceId: wsId, type: 'contact', status: 'new_lead' })
		const { app, mockResults } = createTestApp(objectsRoutes, '/api/objects')
		mockResults.selectQueue = [[buildCrmWorkspace()], []]
		mockResults.insert = [created]

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/objects',
				contactBody({ linkedin_url: 'https://linkedin.com/in/another-jane' }, existing.title),
				{ 'x-workspace-id': wsId },
			),
		)

		expect(res.status).toBe(201)
	})
})

describe('POST /api/graph: contact duplicates', () => {
	const node = (id: string, linkedin_url: string) => ({
		$id: id,
		type: 'contact',
		title: 'Jane Doe',
		status: 'new_lead',
		metadata: { linkedin_url },
	})

	it('returns 409 naming the existing contact when a node matches', async () => {
		const { app, mockResults, calls } = createTestApp(graphRoutes, '/api/graph')
		mockResults.selectQueue = [
			[buildCrmWorkspace()],
			[{ ...existing, url: 'https://www.linkedin.com/in/jane-doe/' }],
		]

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/graph',
				{ nodes: [node('jane', 'https://linkedin.com/in/Jane-Doe?x=1')], edges: [] },
				{ 'x-workspace-id': wsId },
			),
		)

		expect(res.status).toBe(409)
		const body = await res.json()
		expect(body.error.message).toContain(existing.title)
		expect(body.error.message).toContain(existing.id)
		expect(calls.inserts).toHaveLength(0)
	})

	it('returns 409 when two contact nodes in one batch share a profile', async () => {
		const { app, mockResults, calls } = createTestApp(graphRoutes, '/api/graph')
		mockResults.selectQueue = [[buildCrmWorkspace()], []]

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/graph',
				{
					nodes: [
						node('a', 'https://linkedin.com/in/jane-doe'),
						node('b', 'https://www.linkedin.com/in/JANE-DOE/'),
					],
					edges: [],
				},
				{ 'x-workspace-id': wsId },
			),
		)

		expect(res.status).toBe(409)
		const body = await res.json()
		expect(body.error.message).toContain("'b'")
		expect(body.error.message).toContain("'a'")
		expect(calls.inserts).toHaveLength(0)
	})

	it('creates contact nodes when no profile matches', async () => {
		const created = buildObject({ workspaceId: wsId, type: 'contact', status: 'new_lead' })
		const { app, mockResults } = createTestApp(graphRoutes, '/api/graph')
		mockResults.selectQueue = [[buildCrmWorkspace()], []]
		// node returning, node event, autoSubscribe
		mockResults.insertQueue = [[created], [{}], []]

		const res = await app.request(
			jsonRequest(
				'POST',
				'/api/graph',
				{ nodes: [node('jane', 'https://linkedin.com/in/jane-doe')], edges: [] },
				{ 'x-workspace-id': wsId },
			),
		)

		expect(res.status).toBe(201)
	})
})
