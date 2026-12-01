import { insertObject, insertWorkspace } from '../factories'
import { jsonRequest } from '../helpers'
import { createIntegrationApp, db, getTestActorId } from './global-setup'

const { default: objectsRoutes } = await import('../../routes/objects')
const { default: graphRoutes } = await import('../../routes/graph')

// `contact` becomes a valid, statused type through settings.statuses alone
// (getAllValidTypes() merges Object.keys(settings.statuses) with module types).
const CRM_WORKSPACE_SETTINGS = {
	enabled_modules: ['work'],
	display_names: { insight: 'Insight', bet: 'Bet', task: 'Task', contact: 'Contact' },
	statuses: {
		insight: ['new', 'processing'],
		bet: ['opportunity', 'active'],
		task: ['todo', 'done'],
		contact: ['new_lead', 'initial_contact', 'archived'],
	},
	field_definitions: {},
	relationship_types: ['relates_to', 'duplicates'],
}

function createApp() {
	return createIntegrationApp(
		{ path: '/api/objects', module: objectsRoutes },
		{ path: '/api/graph', module: graphRoutes },
	)
}

describe('Contact duplicate detection', () => {
	let workspaceId: string
	let actorId: string

	beforeEach(async () => {
		actorId = getTestActorId()
		const ws = await insertWorkspace(db, actorId, { settings: CRM_WORKSPACE_SETTINGS })
		workspaceId = ws.id
	})

	function postContact(
		app: ReturnType<typeof createApp>,
		linkedinUrl: string | undefined,
		opts: { title?: string; workspaceId?: string } = {},
	) {
		return app.request(
			jsonRequest(
				'POST',
				'/api/objects',
				{
					type: 'contact',
					title: opts.title ?? 'Jane Doe',
					status: 'new_lead',
					...(linkedinUrl !== undefined && { metadata: { linkedin_url: linkedinUrl } }),
				},
				{ 'x-workspace-id': opts.workspaceId ?? workspaceId },
			),
		)
	}

	async function insertContact(
		linkedinUrl: string | null,
		overrides: { status?: string; title?: string; workspaceId?: string } = {},
	) {
		return insertObject(db, overrides.workspaceId ?? workspaceId, actorId, {
			type: 'contact',
			title: overrides.title ?? 'Jane Doe',
			status: overrides.status ?? 'initial_contact',
			metadata: linkedinUrl === null ? {} : { linkedin_url: linkedinUrl },
		})
	}

	describe('POST /api/objects', () => {
		it('rejects a contact whose LinkedIn profile already exists and names the existing one', async () => {
			const app = createApp()
			const existing = await insertContact('https://www.linkedin.com/in/jane-doe')

			const res = await postContact(app, 'https://www.linkedin.com/in/jane-doe')

			expect(res.status).toBe(409)
			const body = await res.json()
			expect(body.error.code).toBe('CONFLICT')
			expect(body.error.message).toContain('Jane Doe')
			expect(body.error.message).toContain(existing?.id)
			expect(body.error.suggestion).toContain('duplicates')
		})

		it.each([
			'https://linkedin.com/in/JANE-DOE',
			'https://www.linkedin.com/in/jane-doe/',
			'https://www.linkedin.com/in/jane-doe?utm_source=share&utm_medium=x',
			'linkedin.com/in/Jane-Doe/#about',
		])('treats %s as the same profile', async (variant) => {
			const app = createApp()
			await insertContact('https://www.linkedin.com/in/jane-doe')

			const res = await postContact(app, variant)

			expect(res.status).toBe(409)
		})

		it('matches when the stored url is the one with the variant', async () => {
			const app = createApp()
			await insertContact('HTTPS://WWW.LINKEDIN.COM/IN/Jane-Doe/?trk=abc')

			const res = await postContact(app, 'https://linkedin.com/in/jane-doe')

			expect(res.status).toBe(409)
		})

		it('creates a contact whose slug nobody has', async () => {
			const app = createApp()
			await insertContact('https://www.linkedin.com/in/jane-doe')

			const res = await postContact(app, 'https://www.linkedin.com/in/someone-else')

			expect(res.status).toBe(201)
		})

		it('does not match a longer slug that merely starts with the same text', async () => {
			const app = createApp()
			await insertContact('https://www.linkedin.com/in/martin-emil-55a6655', { title: 'Martin E' })

			const res = await postContact(app, 'https://www.linkedin.com/in/martin', { title: 'Martin' })

			expect(res.status).toBe(201)
		})

		it('creates a same-name contact when the LinkedIn profile differs', async () => {
			const app = createApp()
			await insertContact('https://www.linkedin.com/in/jane-doe', { title: 'Jane Doe' })

			const res = await postContact(app, 'https://www.linkedin.com/in/jane-doe-2', {
				title: 'Jane Doe',
			})

			expect(res.status).toBe(201)
		})

		it('creates a contact with no linkedin_url, even next to one that has the same name', async () => {
			const app = createApp()
			await insertContact('https://www.linkedin.com/in/jane-doe')

			const res = await postContact(app, undefined)

			expect(res.status).toBe(201)
		})

		it('creates a contact when the existing profile belongs to an archived contact', async () => {
			const app = createApp()
			await insertContact('https://www.linkedin.com/in/jane-doe', { status: 'archived' })

			const res = await postContact(app, 'https://www.linkedin.com/in/jane-doe')

			expect(res.status).toBe(201)
		})

		it('creates a contact when the same profile lives in another workspace', async () => {
			const app = createApp()
			const other = await insertWorkspace(db, actorId, { settings: CRM_WORKSPACE_SETTINGS })
			await insertContact('https://www.linkedin.com/in/jane-doe', { workspaceId: other.id })

			const res = await postContact(app, 'https://www.linkedin.com/in/jane-doe')

			expect(res.status).toBe(201)
		})

		it('does not check other object types for the same url', async () => {
			const app = createApp()
			await insertObject(db, workspaceId, actorId, {
				type: 'task',
				status: 'todo',
				metadata: { linkedin_url: 'https://www.linkedin.com/in/jane-doe' },
			})

			const res = await postContact(app, 'https://www.linkedin.com/in/jane-doe')

			expect(res.status).toBe(201)
		})
	})

	describe('POST /api/graph (the create_objects path)', () => {
		const graphNode = (id: string, linkedinUrl: string) => ({
			$id: id,
			type: 'contact',
			title: 'Jane Doe',
			status: 'new_lead',
			metadata: { linkedin_url: linkedinUrl },
		})

		function postGraph(app: ReturnType<typeof createApp>, nodes: unknown[]) {
			return app.request(
				jsonRequest('POST', '/api/graph', { nodes, edges: [] }, { 'x-workspace-id': workspaceId }),
			)
		}

		it('rejects a contact node whose profile already exists and names the existing contact', async () => {
			const app = createApp()
			const existing = await insertContact('https://www.linkedin.com/in/jane-doe')

			const res = await postGraph(app, [graphNode('jane', 'https://linkedin.com/in/Jane-Doe/')])

			expect(res.status).toBe(409)
			const body = await res.json()
			expect(body.error.message).toContain(existing?.id)
		})

		it('rejects the whole batch and writes nothing when one contact node matches', async () => {
			const app = createApp()
			await insertContact('https://www.linkedin.com/in/jane-doe')

			const res = await postGraph(app, [
				graphNode('new', 'https://www.linkedin.com/in/brand-new'),
				graphNode('dup', 'https://www.linkedin.com/in/jane-doe'),
			])
			expect(res.status).toBe(409)

			const retry = await postGraph(app, [
				graphNode('new', 'https://www.linkedin.com/in/brand-new'),
			])
			expect(retry.status).toBe(201)
		})

		it('rejects two contact nodes with the same profile in one batch', async () => {
			const app = createApp()

			const res = await postGraph(app, [
				graphNode('a', 'https://linkedin.com/in/jane-doe'),
				graphNode('b', 'https://www.linkedin.com/in/JANE-DOE/?x=1'),
			])

			expect(res.status).toBe(409)
		})

		it('creates contact nodes with new profiles', async () => {
			const app = createApp()

			const res = await postGraph(app, [
				graphNode('a', 'https://linkedin.com/in/jane-doe'),
				graphNode('b', 'https://linkedin.com/in/john-roe'),
			])

			expect(res.status).toBe(201)
		})
	})
})
