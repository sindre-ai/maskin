// Kept apart from mcp-gateway so analytics and the Dinero log can read SSE bodies without
// importing the gateway, which imports the tool gate and, through it, the mandates code.

/** Pulls the JSON payloads out of a complete text/event-stream body. */
export function parseSseData(body: string): unknown[] {
	const out: unknown[] = []
	for (const event of body.split(/\r?\n\r?\n/)) {
		const data = event
			.split(/\r?\n/)
			.filter((l) => l.startsWith('data:'))
			.map((l) => l.slice(5).replace(/^ /, ''))
			.join('\n')
		if (!data) continue
		try {
			out.push(JSON.parse(data))
		} catch {
			// A non-JSON event (a keep-alive comment) is not ours to rewrite.
		}
	}
	return out
}
