import { telnyxError } from './telnyx-recordings'

const TELNYX_API = 'https://api.telnyx.com/v2'
const REQUEST_TIMEOUT_MS = 30_000

export interface PlaceAiCallParams {
	/** Telnyx TeXML application (connection) id the call goes out on. */
	connectionId: string
	/** Caller number, plus and digits. */
	from: string
	/** Called number, plus and digits. */
	to: string
	assistantId: string
}

export interface PlacedCall {
	callSid: string | null
	status: string | null
}

/**
 * Starts an outbound call that an AI assistant runs. This is the only place the app places a
 * call, so the no-call-day check in start-call.ts cannot be walked around from inside the app.
 * https://developers.telnyx.com/api-reference/texml-rest-commands/initiate-an-outbound-ai-call
 */
export async function placeAiCall(
	apiKey: string,
	params: PlaceAiCallParams,
	fetchFn: typeof fetch = fetch,
): Promise<PlacedCall> {
	const res = await fetchFn(
		`${TELNYX_API}/texml/ai_calls/${encodeURIComponent(params.connectionId)}`,
		{
			method: 'POST',
			headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ From: params.from, To: params.to, AIAssistantId: params.assistantId }),
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		},
	)
	if (!res.ok) throw await telnyxError(res)
	const body = (await res.json()) as { call_sid?: unknown; status?: unknown }
	return {
		callSid: typeof body.call_sid === 'string' ? body.call_sid : null,
		status: typeof body.status === 'string' ? body.status : null,
	}
}
