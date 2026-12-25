import { AppleSignInButton } from '@/components/auth/apple-sign-in-button'
import { GoogleSignInButton } from '@/components/auth/google-sign-in-button'
import { MicrosoftSignInButton } from '@/components/auth/microsoft-sign-in-button'

/**
 * The provider buttons for the sign-up and login pages. Each button asks the server on its own
 * whether it is on and draws an "or" line under itself. When two are on, only the last "or" line
 * stays, so the page shows the buttons, one "or", then the form. With none on the wrapper is empty
 * and hidden, so the page looks as it always has.
 */
export function SocialSignInButtons({
	redirect,
	className,
}: { redirect?: string; className?: string }) {
	return (
		<div className="flex flex-col gap-3 empty:hidden [&>.or-divider:not(:last-child)]:hidden">
			<AppleSignInButton redirect={redirect} className={className} />
			<GoogleSignInButton redirect={redirect} className={className} />
			<MicrosoftSignInButton redirect={redirect} className={className} />
		</div>
	)
}
