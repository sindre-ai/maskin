import type { MandatStrings } from './types'

/** A host string with {name} slots filled. A missing key renders the key name, never a guess. */
export const text = (
	strings: MandatStrings,
	key: string,
	vars: Record<string, string> = {},
): string => {
	const raw = strings[key]
	if (raw === undefined) return key
	return raw.replace(/\{(\w+)\}/g, (_, name: string) => vars[name] ?? '')
}
