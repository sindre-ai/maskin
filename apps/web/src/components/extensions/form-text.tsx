import type { ExtensionSignatureScheme } from '@/lib/api'
import { useTranslation } from 'react-i18next'

// The webhook and MCP forms are validated in plain .ts modules that return English messages. These
// are the exact messages those modules produce; anything else (for example text the server sent)
// is shown as it came.
const ERROR_KEYS: Record<string, string> = {
	Required: 'extensions.form.error.required',
	'Not a valid path. Use something like $.meeting_id or $.data.items[0].id':
		'extensions.form.error.invalidPath',
	'Not an Ed25519 public key. Paste the 32-byte public key as base64.':
		'extensions.form.error.ed25519Key',
	'Use at least 16 characters, or press Generate': 'extensions.form.error.secretLength',
	'Enter a full https:// address.': 'extensions.form.error.httpsAddress',
	'Paste the vendor API key.': 'extensions.form.error.vendorKey',
}

const SCHEME_KEYS: Record<ExtensionSignatureScheme, string> = {
	'hmac-sha256': 'extensions.form.scheme.hmacSha256',
	'hmac-sha1': 'extensions.form.scheme.hmacSha1',
	timestamp: 'extensions.form.scheme.timestamp',
	ed25519: 'extensions.form.scheme.ed25519',
	'standard-webhooks': 'extensions.form.scheme.standardWebhooks',
	stripe: 'extensions.form.scheme.stripe',
}

/** Translators for the English messages and labels the form modules return. */
export function useFormText() {
	const { t } = useTranslation('area')
	return {
		error: (message: string | undefined): string | undefined => {
			if (!message) return message
			const key = ERROR_KEYS[message]
			return key ? t(key) : message
		},
		scheme: (value: ExtensionSignatureScheme, fallback: string): string => {
			const key = SCHEME_KEYS[value]
			return key ? t(key) : fallback
		},
	}
}
