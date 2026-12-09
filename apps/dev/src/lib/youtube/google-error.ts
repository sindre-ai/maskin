/**
 * What Google said when a YouTube call failed, kept as a short line next to the result code so a
 * 403 explains itself. Only the reason (a fixed word such as insufficientPermissions or
 * quotaExceeded) and Google's message are kept, cut to a short length. The request, a token and
 * any video content never go in. Google's message can quote the request in rare cases, so the line
 * is stored on the action row only, never in the audit table.
 */

export const GOOGLE_ERROR_DETAIL_MAX_CHARS = 300

interface GoogleErrorBody {
	error?: {
		message?: unknown
		errors?: Array<{ reason?: unknown }>
		status?: unknown
	}
}

/** Reads Google's error body as "reason: message", or null when there is nothing readable. */
export async function readGoogleErrorDetail(response: Response): Promise<string | null> {
	try {
		const body = (await response.json()) as GoogleErrorBody
		const reason = body.error?.errors?.[0]?.reason ?? body.error?.status
		const message = body.error?.message
		const parts = [reason, message].filter(
			(part): part is string => typeof part === 'string' && part.trim() !== '',
		)
		if (parts.length === 0) return null
		return parts.join(': ').replace(/\s+/g, ' ').slice(0, GOOGLE_ERROR_DETAIL_MAX_CHARS)
	} catch {
		return null
	}
}

/** The failed result for a non-ok Google response. */
export async function googleFailure(
	response: Response,
): Promise<{ ok: false; code: string; detail?: string }> {
	const detail = await readGoogleErrorDetail(response)
	return { ok: false, code: `http_${response.status}`, ...(detail ? { detail } : {}) }
}
