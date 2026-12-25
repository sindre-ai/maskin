import i18n from './i18n'

// The words of an error the server (or the browser) sent, in the language the screen is in.
// English stays exactly as sent. In Danish, a message we have wording for is translated by its
// text, and an unknown one in the families people can do nothing about (not signed in, not
// allowed, not found, slow down, server broke) gets one plain sentence for its status. Anything
// else (a validation message, a conflict that names the thing) stays as the server wrote it.

function messageKey(message: string): string {
	return `errors.msg.${message
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '')}`
}

function statusKey(status: number): string | null {
	if (status === 401 || status === 403 || status === 404 || status === 429) {
		return `errors.status.${status}`
	}
	if (status >= 500) return 'errors.status.5xx'
	return null
}

export function localizeApiMessage(status: number, message: string): string {
	if (i18n.language !== 'da') return message
	const byText = messageKey(message)
	if (i18n.exists(byText, { ns: 'leftovers' })) return i18n.t(byText, { ns: 'leftovers' })
	const byStatus = statusKey(status)
	return byStatus ? i18n.t(byStatus, { ns: 'leftovers' }) : message
}
