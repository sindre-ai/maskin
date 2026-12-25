import i18n from '@/lib/i18n'
import type { TOptions } from 'i18next'

/** The search wording ("search" namespace) for code that is not a React component. */
export function st(key: string, options?: TOptions): string {
	return i18n.t(key, { ns: 'search', ...options }) as string
}
