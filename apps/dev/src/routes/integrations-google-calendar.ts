import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi'
import type { Database } from '@maskin/db'
import { trackIntegrationToolCalled } from '../lib/analytics/integration-events'
import { createApiError, validationFailureHook } from '../lib/errors'
import { canRead, canWrite, resolveAgentAccess } from '../lib/integrations/agent-access'
import { IntegrationAuthRevokedError, ScopeDeniedError } from '../lib/integrations/errors'
import {
	getCredential,
	getIntegrationCredential,
	listActiveIntegrationRows,
} from '../lib/integrations/lookup'
import { TokenManager } from '../lib/integrations/oauth/token-manager'
import {
	CALENDAR_DEFAULT_FUTURE_DAYS,
	CalendarError,
	createEvent,
	deleteEvent,
	listCalendars,
	listEvents,
	updateEvent,
} from '../lib/integrations/providers/google-calendar/calendar'
import { readContextFor } from '../lib/integrations/read-context'
import { getProvider } from '../lib/integrations/registry'
import { accessDeniedMessage } from '../lib/integrations/tool-gate'
import { errorSchema, workspaceIdHeader } from '../lib/openapi-schemas'
import { callingSessionId } from '../lib/session-flow'
import { assertWorkspaceWriterRole } from '../lib/workspace-auth'

/**
 * Read and write the connected Google Calendar through the Calendar API.
 *
 * Behind the google_calendar_list_calendars and google_calendar_list_events MCP tools. Google's
 * hosted Calendar tool server can refuse our sign-in with a 401 while the normal API accepts the
 * same token, so these routes keep agents reading calendars when the hosted tools are down.
 * Reads need "Read" or "Read & write". Creating, changing and cancelling an event
 * (google_calendar_create_event, google_calendar_update_event, google_calendar_delete_event) need
 * "Read & write"; an agent with "Read" is refused and stays read only.
 *
 * Access is the integration grant. Several Google accounts can
 * be connected, so a call may name one; without a name the first connected account is used.
 */

type Env = {
	Variables: {
		db: Database
		actorId: string
		workspaceRole?: string
		apiKeySessionId?: string | null
		maskinSessionId?: string
	}
}

const app = new OpenAPIHono<Env>({ defaultHook: validationFailureHook })

const LIST_CALENDARS_TOOL_NAME = 'google_calendar_list_calendars'
const LIST_EVENTS_TOOL_NAME = 'google_calendar_list_events'
const CREATE_EVENT_TOOL_NAME = 'google_calendar_create_event'
const UPDATE_EVENT_TOOL_NAME = 'google_calendar_update_event'
const DELETE_EVENT_TOOL_NAME = 'google_calendar_delete_event'

const accountSchema = z
	.string()
	.trim()
	.min(3)
	.max(320)
	.optional()
	.describe('Google account email, when several are connected.')

type Fail = {
	status: 400 | 403 | 404 | 409 | 422 | 502
	body: ReturnType<typeof createApiError>
}

const fail = (
	status: Fail['status'],
	code: Parameters<typeof createApiError>[0],
	message: string,
	suggestion?: string,
): Fail => ({ status, body: createApiError(code, message, undefined, suggestion) })

/** The agent named a Google account it cannot use here. The message lists the ones it can. */
class CalendarAccountError extends Error {}

/**
 * A live access token for the caller, and the failure to answer with. The credential is read
 * through Keychain so the read is gated and audited; access is then checked against that row.
 */
async function calendarTokenFor(
	db: Database,
	input: {
		workspaceId: string
		actorId: string
		account?: string
		toolName: string
		/** The access the tool asks for. Reading is the default. */
		need?: 'read' | 'write'
	},
): Promise<{ accessToken: string } | { failure: Fail }> {
	const { workspaceId, actorId, account, toolName } = input
	const need = input.need ?? 'read'
	const mayUse = need === 'write' ? canWrite : canRead
	const ctx = readContextFor(actorId, `google-calendar:${need === 'write' ? 'write' : 'read'}`)

	let credential: Awaited<ReturnType<typeof getCredential>> | null = null
	try {
		if (!account) {
			credential = await getIntegrationCredential(db, workspaceId, 'google-calendar', actorId, {
				fallbackToAnyActor: true,
				ctx,
			})
		} else {
			const rows = await listActiveIntegrationRows(db, workspaceId, 'google-calendar')
			const wanted = account.trim().toLowerCase()
			const chosen = rows.find((r) => r.externalId?.toLowerCase() === wanted)
			// Said the same way for an address that is not connected and one this agent may not use,
			// so the answer does not confirm whose calendar is connected.
			const allowed: string[] = []
			let usable = false
			for (const row of rows) {
				const access = (await resolveAgentAccess(db, workspaceId, row.id, actorId)) ?? 'none'
				if (!mayUse(access) || !row.externalId) continue
				allowed.push(row.externalId)
				if (row.id === chosen?.id) usable = true
			}
			if (!chosen || !usable) {
				throw new CalendarAccountError(
					`No Google account ${account} is available to you here. ${
						allowed.length > 0
							? `Accounts you can use: ${allowed.join(', ')}.`
							: 'You have no Google Calendar account you can use for this.'
					}`,
				)
			}
			credential = await getCredential(db, workspaceId, chosen.id, ctx)
		}
	} catch (err) {
		if (err instanceof ScopeDeniedError) {
			return {
				failure: fail(
					403,
					'FORBIDDEN',
					'You do not have access to Google Calendar in this workspace. A workspace admin can grant it under Settings → Integrations.',
				),
			}
		}
		if (err instanceof CalendarAccountError) {
			return { failure: fail(404, 'NOT_FOUND', err.message) }
		}
		throw err
	}
	if (!credential) {
		return {
			failure: fail(
				404,
				'NOT_FOUND',
				'Google Calendar is not connected in this workspace.',
				'Ask a person to connect Google Calendar in Settings → Integrations.',
			),
		}
	}

	const access = (await resolveAgentAccess(db, workspaceId, credential.id, actorId)) ?? 'none'
	if (!mayUse(access)) {
		return {
			failure: fail(
				403,
				'FORBIDDEN',
				accessDeniedMessage({
					providerLabel: 'Google Calendar',
					toolName,
					kind: need,
					access,
				}),
			),
		}
	}

	try {
		const accessToken = await new TokenManager().getValidToken(
			db,
			credential.id,
			getProvider('google-calendar'),
		)
		return { accessToken }
	} catch (err) {
		if (err instanceof IntegrationAuthRevokedError) {
			return {
				failure: fail(
					409,
					'CONFLICT',
					'Google Calendar cannot be used right now. A person needs to reconnect Google Calendar in Settings → Integrations.',
				),
			}
		}
		throw err
	}
}

function calendarFailureFor(err: CalendarError): Fail {
	switch (err.code) {
		case 'INVALID_INPUT':
			return fail(400, 'BAD_REQUEST', err.message)
		case 'NOT_FOUND':
			return fail(404, 'NOT_FOUND', err.message)
		case 'RECONSENT_REQUIRED':
		case 'INSUFFICIENT_SCOPE':
			return fail(409, 'CONFLICT', err.message)
		case 'REJECTED':
			return fail(422, 'BAD_REQUEST', err.message)
		default:
			return fail(502, 'INTERNAL_ERROR', err.message)
	}
}

const errorResponses = {
	400: { description: 'Invalid', content: { 'application/json': { schema: errorSchema } } },
	403: { description: 'Not allowed', content: { 'application/json': { schema: errorSchema } } },
	404: { description: 'Not found', content: { 'application/json': { schema: errorSchema } } },
	409: { description: 'Conflict', content: { 'application/json': { schema: errorSchema } } },
	422: { description: 'Refused', content: { 'application/json': { schema: errorSchema } } },
	502: { description: 'Calendar error', content: { 'application/json': { schema: errorSchema } } },
}

const calendarsRoute = createRoute({
	method: 'get',
	path: '/calendars',
	tags: ['integrations'],
	summary: 'List calendars through the normal Google Calendar API',
	description:
		'Calendars the connected Google account can see, with id, name, access role, time zone and whether it is the primary one. Needs "Read" or "Read & write" access to Google Calendar.',
	request: {
		headers: workspaceIdHeader,
		query: z.object({ account: accountSchema, page_token: z.string().optional() }),
	},
	responses: {
		200: {
			description: 'Calendars',
			content: {
				'application/json': {
					schema: z.object({
						calendars: z.array(
							z.object({
								calendar_id: z.string(),
								summary: z.string(),
								primary: z.boolean(),
								access_role: z.string(),
								time_zone: z.string().nullable(),
							}),
						),
						next_page_token: z.string().nullable(),
					}),
				},
			},
		},
		...errorResponses,
	},
})

app.openapi(calendarsRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')

	const auth = await calendarTokenFor(db, {
		workspaceId,
		actorId,
		account: query.account,
		toolName: LIST_CALENDARS_TOOL_NAME,
	})
	if ('failure' in auth) return c.json(auth.failure.body, auth.failure.status)

	try {
		const result = await listCalendars(auth.accessToken, { pageToken: query.page_token })
		return c.json(result, 200)
	} catch (err) {
		if (!(err instanceof CalendarError)) throw err
		const f = calendarFailureFor(err)
		return c.json(f.body, f.status)
	}
})

const attendeeSchema = z.object({
	email: z.string(),
	name: z.string(),
	response_status: z.string(),
	organizer: z.boolean(),
	self: z.boolean(),
})

const eventSchema = z.object({
	event_id: z.string(),
	calendar_id: z.string(),
	summary: z.string(),
	start: z.string(),
	end: z.string(),
	all_day: z.boolean(),
	location: z.string(),
	organizer: z.object({ email: z.string(), name: z.string(), self: z.boolean() }).nullable(),
	attendees: z.array(attendeeSchema),
	attendee_count: z.number().int(),
	attendees_truncated: z.boolean(),
	self_attending: z.boolean(),
	self_response: z.string().nullable(),
	status: z.string(),
	html_link: z.string().nullable(),
})

const eventsRoute = createRoute({
	method: 'get',
	path: '/events',
	tags: ['integrations'],
	summary: 'List calendar events through the normal Google Calendar API',
	description: `Events in a time window, in start order, with recurring events expanded, through the normal Google Calendar API. Defaults to the next ${CALENDAR_DEFAULT_FUTURE_DAYS} days on the primary calendar. Each event carries summary, start, end, attendees (first 20, with count and whether the calendar owner is on it and their answer), location, organizer, status and link. Needs "Read" or "Read & write" access to Google Calendar.`,
	request: {
		headers: workspaceIdHeader,
		query: z.object({
			account: accountSchema,
			calendar_id: z.string().optional(),
			time_min: z.string().optional(),
			time_max: z.string().optional(),
			max_results: z.coerce.number().int().min(1).max(50).optional(),
			q: z.string().max(200).optional(),
			page_token: z.string().optional(),
		}),
	},
	responses: {
		200: {
			description: 'Events',
			content: {
				'application/json': {
					schema: z.object({
						calendar_id: z.string(),
						time_min: z.string(),
						time_max: z.string(),
						events: z.array(eventSchema),
						next_page_token: z.string().nullable(),
					}),
				},
			},
		},
		...errorResponses,
	},
})

app.openapi(eventsRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const query = c.req.valid('query')

	const auth = await calendarTokenFor(db, {
		workspaceId,
		actorId,
		account: query.account,
		toolName: LIST_EVENTS_TOOL_NAME,
	})
	if ('failure' in auth) return c.json(auth.failure.body, auth.failure.status)

	try {
		const result = await listEvents(auth.accessToken, {
			calendarId: query.calendar_id,
			timeMin: query.time_min,
			timeMax: query.time_max,
			maxResults: query.max_results,
			query: query.q,
			pageToken: query.page_token,
		})
		return c.json(result, 200)
	} catch (err) {
		if (!(err instanceof CalendarError)) throw err
		const f = calendarFailureFor(err)
		return c.json(f.body, f.status)
	}
})

// ---- create, update and cancel an event ----------------------------------------------------
//
// "Read & write" only. Nobody is emailed and no Meet link is made unless the call asks for it:
// send_updates defaults to none and add_meet to false.

const sendUpdatesSchema = z
	.enum(['none', 'all', 'externalOnly'])
	.optional()
	.describe('Who Google emails about this change. Default none.')

const timeSchema = z
	.string()
	.min(10)
	.max(40)
	.describe(
		'A date (2026-12-07, all-day) or a date and time with offset (2026-12-07T11:30:00+01:00).',
	)

const eventFieldsShape = {
	account: accountSchema,
	calendar_id: z.string().min(1).max(255).optional(),
	description: z.string().max(8000).optional(),
	location: z.string().max(1024).optional(),
	time_zone: z.string().min(1).max(64).optional(),
	recurrence: z.array(z.string().min(1).max(500)).max(10).optional(),
	reminders: z
		.object({
			use_default: z.boolean().optional(),
			overrides: z
				.array(
					z.object({
						method: z.enum(['email', 'popup']),
						minutes: z.number().int().min(0).max(40_320),
					}),
				)
				.max(5)
				.optional(),
		})
		.optional(),
	visibility: z.enum(['default', 'public', 'private', 'confidential']).optional(),
	color_id: z.enum(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']).optional(),
	free_busy: z.enum(['busy', 'free']).optional(),
	add_meet: z.boolean().optional(),
	send_updates: sendUpdatesSchema,
}

const emailList = z.array(z.string().min(3).max(320)).max(100)

const writtenEventSchema = eventSchema.extend({ meet_link: z.string().nullable() })

const createBodySchema = z.object({
	...eventFieldsShape,
	summary: z.string().min(1).max(1024),
	start: timeSchema,
	end: timeSchema,
	attendees: emailList.optional(),
})

const updateBodySchema = z.object({
	...eventFieldsShape,
	summary: z.string().min(1).max(1024).optional(),
	start: timeSchema.optional(),
	end: timeSchema.optional(),
	add_attendees: emailList.optional(),
	remove_attendees: emailList.optional(),
})

const eventIdParam = z.object({ event_id: z.string().min(1).max(1024) })

const createEventRoute = createRoute({
	method: 'post',
	path: '/events',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Create a calendar event through the normal Google Calendar API',
	description:
		'Creates one event on the connected Google Calendar (primary unless calendar_id is given). No Meet link unless add_meet is true, and nobody is emailed unless send_updates is all or externalOnly. Needs "Read & write" access to Google Calendar.',
	request: {
		headers: workspaceIdHeader,
		body: { content: { 'application/json': { schema: createBodySchema } }, required: true },
	},
	responses: {
		201: {
			description: 'Created',
			content: { 'application/json': { schema: writtenEventSchema } },
		},
		...errorResponses,
	},
})

const updateEventRoute = createRoute({
	method: 'patch',
	path: '/events/{event_id}',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Change a calendar event through the normal Google Calendar API',
	description:
		'Changes only the fields passed. Guests are added or removed by address with add_attendees and remove_attendees. Nobody is emailed unless send_updates is all or externalOnly. Needs "Read & write" access to Google Calendar.',
	request: {
		headers: workspaceIdHeader,
		params: eventIdParam,
		body: { content: { 'application/json': { schema: updateBodySchema } }, required: true },
	},
	responses: {
		200: {
			description: 'Changed',
			content: { 'application/json': { schema: writtenEventSchema } },
		},
		...errorResponses,
	},
})

const deleteEventRoute = createRoute({
	method: 'delete',
	path: '/events/{event_id}',
	'x-viewer-policy': 'writer',
	tags: ['integrations'],
	summary: 'Cancel a calendar event through the normal Google Calendar API',
	description:
		'Cancels one event. Guests are emailed only if send_updates is all or externalOnly. Needs "Read & write" access to Google Calendar.',
	request: {
		headers: workspaceIdHeader,
		params: eventIdParam,
		query: z.object({
			account: accountSchema,
			calendar_id: z.string().min(1).max(255).optional(),
			send_updates: sendUpdatesSchema,
		}),
	},
	responses: {
		200: {
			description: 'Cancelled',
			content: {
				'application/json': {
					schema: z.object({
						calendar_id: z.string(),
						event_id: z.string(),
						deleted: z.literal(true),
					}),
				},
			},
		},
		...errorResponses,
	},
})

/**
 * One usage event per call of a write tool: ids and outcome only, never what was written. Returns
 * the function a handler calls once with the outcome (null error code means success).
 */
function writeTracker(input: {
	workspaceId: string
	actorId: string
	sessionId: string | null
	tool: string
}) {
	return (errorCode: string | null) =>
		trackIntegrationToolCalled({
			provider: 'google-calendar',
			tool: input.tool,
			outcome: errorCode ? 'error' : 'success',
			errorCode,
			actorId: input.actorId,
			sessionId: input.sessionId,
			workspaceId: input.workspaceId,
		})
}

app.openapi(createEventRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const input = c.req.valid('json')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const track = writeTracker({
		workspaceId,
		actorId,
		sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')) ?? null,
		tool: CREATE_EVENT_TOOL_NAME,
	})

	const auth = await calendarTokenFor(db, {
		workspaceId,
		actorId,
		account: input.account,
		toolName: CREATE_EVENT_TOOL_NAME,
		need: 'write',
	})
	if ('failure' in auth) {
		await track(`http_${auth.failure.status}`)
		return c.json(auth.failure.body, auth.failure.status)
	}

	try {
		const event = await createEvent(auth.accessToken, {
			calendarId: input.calendar_id,
			summary: input.summary,
			description: input.description,
			start: input.start,
			end: input.end,
			timeZone: input.time_zone,
			location: input.location,
			attendees: input.attendees,
			recurrence: input.recurrence,
			reminders: input.reminders && {
				useDefault: input.reminders.use_default,
				overrides: input.reminders.overrides,
			},
			visibility: input.visibility,
			colorId: input.color_id,
			freeBusy: input.free_busy,
			addMeet: input.add_meet,
			sendUpdates: input.send_updates,
		})
		await track(null)
		return c.json(event, 201)
	} catch (err) {
		if (!(err instanceof CalendarError)) throw err
		await track(err.code)
		const f = calendarFailureFor(err)
		return c.json(f.body, f.status)
	}
})

app.openapi(updateEventRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { event_id: eventId } = c.req.valid('param')
	const input = c.req.valid('json')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const track = writeTracker({
		workspaceId,
		actorId,
		sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')) ?? null,
		tool: UPDATE_EVENT_TOOL_NAME,
	})

	const auth = await calendarTokenFor(db, {
		workspaceId,
		actorId,
		account: input.account,
		toolName: UPDATE_EVENT_TOOL_NAME,
		need: 'write',
	})
	if ('failure' in auth) {
		await track(`http_${auth.failure.status}`)
		return c.json(auth.failure.body, auth.failure.status)
	}

	try {
		const event = await updateEvent(auth.accessToken, {
			calendarId: input.calendar_id,
			eventId,
			summary: input.summary,
			description: input.description,
			start: input.start,
			end: input.end,
			timeZone: input.time_zone,
			location: input.location,
			addAttendees: input.add_attendees,
			removeAttendees: input.remove_attendees,
			recurrence: input.recurrence,
			reminders: input.reminders && {
				useDefault: input.reminders.use_default,
				overrides: input.reminders.overrides,
			},
			visibility: input.visibility,
			colorId: input.color_id,
			freeBusy: input.free_busy,
			addMeet: input.add_meet,
			sendUpdates: input.send_updates,
		})
		await track(null)
		return c.json(event, 200)
	} catch (err) {
		if (!(err instanceof CalendarError)) throw err
		await track(err.code)
		const f = calendarFailureFor(err)
		return c.json(f.body, f.status)
	}
})

app.openapi(deleteEventRoute, async (c) => {
	const db = c.get('db')
	const actorId = c.get('actorId')
	const { 'x-workspace-id': workspaceId } = c.req.valid('header')
	const { event_id: eventId } = c.req.valid('param')
	const query = c.req.valid('query')
	assertWorkspaceWriterRole(c.get('workspaceRole'))
	const track = writeTracker({
		workspaceId,
		actorId,
		sessionId: callingSessionId(c.get('apiKeySessionId'), c.get('maskinSessionId')) ?? null,
		tool: DELETE_EVENT_TOOL_NAME,
	})

	const auth = await calendarTokenFor(db, {
		workspaceId,
		actorId,
		account: query.account,
		toolName: DELETE_EVENT_TOOL_NAME,
		need: 'write',
	})
	if ('failure' in auth) {
		await track(`http_${auth.failure.status}`)
		return c.json(auth.failure.body, auth.failure.status)
	}

	try {
		const result = await deleteEvent(auth.accessToken, {
			calendarId: query.calendar_id,
			eventId,
			sendUpdates: query.send_updates,
		})
		await track(null)
		return c.json(result, 200)
	} catch (err) {
		if (!(err instanceof CalendarError)) throw err
		await track(err.code)
		const f = calendarFailureFor(err)
		return c.json(f.body, f.status)
	}
})

export default app
