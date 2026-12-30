export const ApiErrorCode = {
	VALIDATION_ERROR: 'VALIDATION_ERROR',
	NOT_FOUND: 'NOT_FOUND',
	UNAUTHORIZED: 'UNAUTHORIZED',
	FORBIDDEN: 'FORBIDDEN',
	CONFLICT: 'CONFLICT',
	RATE_LIMITED: 'RATE_LIMITED',
	BAD_REQUEST: 'BAD_REQUEST',
	INTERNAL_ERROR: 'INTERNAL_ERROR',
	PLAN_CAP_EXCEEDED: 'PLAN_CAP_EXCEEDED',
	// A raw file upload went past UPLOAD_MAX_FILE_BYTES. 413.
	FILE_TOO_LARGE: 'FILE_TOO_LARGE',
	// A raw file upload arrived as multipart/form-data; it takes the bytes as the request body. 415.
	UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
	// The workspace signed up through the card step and has not put a card down yet, so nothing
	// runs. 402 like PLAN_CAP_EXCEEDED; the client offers "Add card".
	TRIAL_NOT_STARTED: 'TRIAL_NOT_STARTED',
	// The card is a plain card that already started a free trial. 409.
	TRIAL_CARD_ALREADY_USED: 'TRIAL_CARD_ALREADY_USED',
	// The promo code is not valid at the moment the trial starts (wrong, expired or used up). 400.
	TRIAL_PROMO_CODE_INVALID: 'TRIAL_PROMO_CODE_INVALID',
	AUTH_REVOKED: 'AUTH_REVOKED',
	// Workspace-membership entitlement gates (distinct from PLAN_CAP_EXCEEDED,
	// which is token-usage-specific and returns 402). These are
	// authorization-style "not entitled to add more" failures and return 403,
	// matching how enterpriseGranted gate failures are already surfaced. See
	// apps/dev/src/lib/workspace-capacity.ts.
	SEAT_CAP_EXCEEDED: 'SEAT_CAP_EXCEEDED',
	OWNERSHIP_CAP_EXCEEDED: 'OWNERSHIP_CAP_EXCEEDED',
	// The workspace's plan allows no more flows (FLOW_CAPS in billing-caps.ts). 403.
	FLOW_CAP_EXCEEDED: 'FLOW_CAP_EXCEEDED',
	// A message body matched a high-confidence secret pattern (Keychain backstop).
	RAW_SECRET_DETECTED: 'RAW_SECRET_DETECTED',
	// Keychain: another active or pending-undo key in the workspace has the same env var slug.
	NAME_TAKEN: 'NAME_TAKEN',
	// Keychain: a credential name matched a high-confidence secret pattern.
	NAME_LOOKS_LIKE_SECRET: 'NAME_LOOKS_LIKE_SECRET',
	// A person locked this item against agent changes, so an agent's change is refused. 423.
	LOCKED: 'LOCKED',
	// File writes (apps/dev/src/lib/file-write-guard.ts). The message of each carries the
	// recovery step, because the MCP layer rethrows only the message.
	// A content update would shrink a good file sharply. 409.
	FILE_SHRINK_BLOCKED: 'FILE_SHRINK_BLOCKED',
	// The bytes received are not the size the caller said. 422.
	SIZE_MISMATCH: 'SIZE_MISMATCH',
	// The bytes received do not hash to the sha256 the caller said. 422.
	CHECKSUM_MISMATCH: 'CHECKSUM_MISMATCH',
	// Base64 text sent as utf8 for a binary type, so the text itself would be stored. 400.
	ENCODING_MISMATCH: 'ENCODING_MISMATCH',
	// An agent's saved system prompt would be replaced by an empty one. 422.
	SYSTEM_PROMPT_WOULD_EMPTY: 'SYSTEM_PROMPT_WOULD_EMPTY',
} as const

export type ApiErrorCode = (typeof ApiErrorCode)[keyof typeof ApiErrorCode]

export interface ApiErrorDetail {
	field: string
	message: string
	expected?: string
	received?: string
}

export interface ApiErrorResponse {
	error: {
		code: ApiErrorCode
		message: string
		details?: ApiErrorDetail[]
		suggestion?: string
	}
}

export function createApiError(
	code: ApiErrorCode,
	message: string,
	details?: ApiErrorDetail[],
	suggestion?: string,
): ApiErrorResponse {
	return {
		error: {
			code,
			message,
			...(details?.length ? { details } : {}),
			...(suggestion ? { suggestion } : {}),
		},
	}
}

export function mapStatusToCode(status: number): ApiErrorCode {
	switch (status) {
		case 400:
			return ApiErrorCode.BAD_REQUEST
		case 401:
			return ApiErrorCode.UNAUTHORIZED
		case 403:
			return ApiErrorCode.FORBIDDEN
		case 404:
			return ApiErrorCode.NOT_FOUND
		case 409:
			return ApiErrorCode.CONFLICT
		case 423:
			return ApiErrorCode.LOCKED
		case 429:
			return ApiErrorCode.RATE_LIMITED
		default:
			return ApiErrorCode.INTERNAL_ERROR
	}
}
