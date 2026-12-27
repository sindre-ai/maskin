/**
 * Shapes the reply of create_file and update_file. A base64 file is echoed back whole by
 * the API (about 4/3 of its size), which fills the agent's context and is one more long
 * base64 string in front of the model. Drop it and say so: the caller already has the bytes,
 * and `sizeBytes` and `sha256` are what it needs to check the write.
 */
export function omitBase64Content(result: unknown): unknown {
	if (!result || typeof result !== 'object') return result
	const file = result as Record<string, unknown>
	if (file.encoding !== 'base64' || typeof file.content !== 'string' || file.contentOmitted) {
		return result
	}
	const { content: _content, ...rest } = file
	return { ...rest, content_omitted: true }
}
