/** Why a provider sign-in came back to the login page. Keys match the server's reasons. */
export const SOCIAL_ERROR_MESSAGES: Record<string, string> = {
	email_unverified:
		'Your sign-in provider has not confirmed this email address, so we cannot sign you in.',
	email_not_proven:
		'Confirm this email first: sign in with an emailed link, then you can use this sign-in method.',
	ambiguous_email:
		'More than one account matches this email. Sign in with your password or ask for help.',
	not_a_person: 'This email belongs to an account that cannot sign in this way.',
	provider_already_linked:
		'This email already has a different account for this sign-in method. Sign in with your password.',
	identity_conflict: 'This sign-in is already linked to another account.',
	denied: 'Sign-in was cancelled.',
	failed: 'Sign-in did not work. Please try again.',
	expired: 'That sign-in took too long. Please try again.',
}

/** The message for a reason in the URL, or undefined for anything we did not send. */
export function socialErrorMessage(reason: unknown): string | undefined {
	return typeof reason === 'string' && Object.hasOwn(SOCIAL_ERROR_MESSAGES, reason)
		? SOCIAL_ERROR_MESSAGES[reason]
		: undefined
}
