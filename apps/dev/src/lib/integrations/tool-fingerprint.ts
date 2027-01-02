import { createHash } from 'node:crypto'

/**
 * A fingerprint of what a tool's definition says: its name, its full description and the shape of
 * its input. It is what a person looked at when the tool was connected, so a later change to any
 * of the three is something to notice. Hashed only, the text itself is not kept.
 */
export interface ToolDefinition {
	name: string
	description?: string | null
	inputSchema?: unknown
	/** Only the pin reads these two. The first fingerprint (fingerprintTool) did not cover them. */
	outputSchema?: unknown
	annotations?: unknown
	title?: string | null
}

/** Stable JSON: object keys sorted, so the same shape always hashes the same. */
function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
	if (value && typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
	}
	return JSON.stringify(value ?? null)
}

export function fingerprintTool(tool: ToolDefinition): string {
	const body = canonical({
		name: tool.name,
		description: tool.description ?? '',
		input: tool.inputSchema ?? null,
	})
	return createHash('sha256').update(body).digest('hex')
}

/**
 * The pin of a tool: a hash of its full definition and the text the hash was taken from, kept
 * together so a later change can be shown as old text beside new text. Unlike fingerprintTool it
 * also covers the output schema, the annotations and the title. The hash is over the whole
 * definition as the server sent it; the text copies are capped for storage, and a copy that was cut
 * says so (truncated) rather than passing for the whole.
 */
export interface ToolPin {
	hash: string
	description: string
	input: string
	output: string
	annotations: string
	title: string
	truncated: boolean
}

const PIN_DESCRIPTION_MAX = 20_000
const PIN_SCHEMA_MAX = 30_000

/** Readable stable JSON for a schema: sorted keys, two-space indent. */
function readable(value: unknown): string {
	if (value === undefined || value === null) return ''
	const sort = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(sort)
		if (v && typeof v === 'object') {
			return Object.fromEntries(
				Object.entries(v as Record<string, unknown>)
					.filter(([, x]) => x !== undefined)
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([k, x]) => [k, sort(x)]),
			)
		}
		return v
	}
	return JSON.stringify(sort(value), null, 2)
}

/** Hash of the full definition: name, title, description, input, output and annotations. */
export function pinHash(tool: ToolDefinition): string {
	const body = canonical({
		name: tool.name,
		title: tool.title ?? '',
		description: tool.description ?? '',
		input: tool.inputSchema ?? null,
		output: tool.outputSchema ?? null,
		annotations: tool.annotations ?? null,
	})
	return createHash('sha256').update(body).digest('hex')
}

export function pinTool(tool: ToolDefinition): ToolPin {
	const description = tool.description ?? ''
	const input = readable(tool.inputSchema)
	const output = readable(tool.outputSchema)
	const annotations = readable(tool.annotations)
	const truncated =
		description.length > PIN_DESCRIPTION_MAX ||
		input.length > PIN_SCHEMA_MAX ||
		output.length > PIN_SCHEMA_MAX
	return {
		hash: pinHash(tool),
		description: description.slice(0, PIN_DESCRIPTION_MAX),
		input: input.slice(0, PIN_SCHEMA_MAX),
		output: output.slice(0, PIN_SCHEMA_MAX),
		annotations: annotations.slice(0, 2_000),
		title: (tool.title ?? '').slice(0, 300),
		truncated,
	}
}
