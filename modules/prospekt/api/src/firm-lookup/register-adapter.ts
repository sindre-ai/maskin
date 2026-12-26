import { createFixtureAdapter } from './fixture-adapter'
import type { RegisterAdapter } from './types'

/**
 * The one explicit setting that lets the sample file answer. Off unless set to true or 1, so a
 * production instance with no real register adapter offers no firm lookups at all. Turn it on for
 * tests, demos and local work only.
 */
export function isSampleRegisterAllowed(
	raw: string | undefined = process.env.PROSPEKT_ALLOW_SAMPLE_REGISTER,
): boolean {
	const value = raw?.trim().toLowerCase()
	return value === 'true' || value === '1'
}

/**
 * The one place that says which register answers, or null when none may. There is no real register
 * adapter yet; when it exists and the login is in place, return it here before the sample check:
 * the service, the route and the tools do not change. The sample never answers unless the setting
 * above allows it.
 */
export function getRegisterAdapter(): RegisterAdapter | null {
	if (isSampleRegisterAllowed()) return createFixtureAdapter()
	return null
}

/** True when a register adapter may answer, so firm lookups are offered at all. */
export function firmLookupsAvailable(): boolean {
	return getRegisterAdapter() !== null
}
