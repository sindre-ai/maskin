import { createFixtureAdapter } from './fixture-adapter'
import type { RegisterAdapter } from './types'

/**
 * The one place that says which register answers. Today it is the sample file. When the real
 * register adapter exists and the login is in place, return it here: the service, the route and
 * the tools do not change.
 */
export function getRegisterAdapter(): RegisterAdapter {
	return createFixtureAdapter()
}
