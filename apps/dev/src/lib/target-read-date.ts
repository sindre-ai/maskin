/** Metadata key on a target object: when its `actual` number was last saved (ISO time). */
export const ACTUAL_READ_AT_KEY = 'actual_read_at'

/**
 * The metadata a target object ends up with after a write: the patch merged over what is stored,
 * with the read date set to `now` when the patch carries the number (`actual`) and left alone
 * otherwise, so saving only a source or target keeps the date. The server owns the key: one sent
 * in the patch is ignored.
 */
export function withActualReadStamp(
	stored: Record<string, unknown> | null,
	patch: Record<string, unknown>,
	now: Date,
): Record<string, unknown> {
	const { [ACTUAL_READ_AT_KEY]: _ignored, ...rest } = patch
	const merged: Record<string, unknown> = { ...(stored ?? {}), ...rest }
	if (typeof rest.actual === 'number') merged[ACTUAL_READ_AT_KEY] = now.toISOString()
	return merged
}

/** The stored read date of a target object as an ISO string, or undefined when there is none. */
export function actualReadAt(metadata: unknown): string | undefined {
	if (!metadata || typeof metadata !== 'object') return undefined
	const value = (metadata as Record<string, unknown>)[ACTUAL_READ_AT_KEY]
	return typeof value === 'string' && !Number.isNaN(new Date(value).getTime()) ? value : undefined
}
