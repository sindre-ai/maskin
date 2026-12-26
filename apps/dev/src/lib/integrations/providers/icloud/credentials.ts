/**
 * What is sealed for an iCloud connection: one JSON document, so a connection is one credential
 * row, one envelope and one audit trail. The app-specific password lives only in here.
 */
export interface ICloudCredentials {
	apple_id: string
	app_password: string
}

export const ICLOUD_APPLE_ID_MAX_LENGTH = 320
export const ICLOUD_PASSWORD_MAX_LENGTH = 64

export function encodeICloudCredentials(c: ICloudCredentials): string {
	return JSON.stringify({ apple_id: c.apple_id, app_password: c.app_password })
}

/** The inverse of encodeICloudCredentials. Null for anything that is not a well-formed value. */
export function decodeICloudCredentials(value: string): ICloudCredentials | null {
	try {
		const parsed: unknown = JSON.parse(value)
		if (typeof parsed !== 'object' || parsed === null) return null
		const { apple_id, app_password } = parsed as Record<string, unknown>
		if (typeof apple_id !== 'string' || typeof app_password !== 'string') return null
		if (!apple_id || !app_password) return null
		return { apple_id, app_password }
	} catch {
		return null
	}
}

/**
 * Apple shows an app-specific password as four groups of four letters joined by dashes
 * (abcd-efgh-ijkl-mnop). Apple accepts it with or without the dashes; the stored form has neither
 * dashes nor spaces.
 */
export function cleanAppPassword(raw: string): string {
	return raw.replace(/[\s-]+/g, '')
}
