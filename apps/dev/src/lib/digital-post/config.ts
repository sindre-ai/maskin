import { z } from 'zod'
import { DEFAULT_TEST_BASE, resolveBase } from './client'

/**
 * Settings for the Digital Post receiver, read from env. TEST ENVIRONMENT ONLY: the base URL must
 * be a host under test.digitalpost.dk, so a production URL fails here before anything is called.
 * Nothing reads this yet; the poller is not wired into app boot.
 */
const schema = z.object({
	DIGITAL_POST_BASE_URL: z.string().default(DEFAULT_TEST_BASE),
	DIGITAL_POST_CERT_PATH: z.string().min(1),
	DIGITAL_POST_KEY_PATH: z.string().min(1),
	/** The "Authorization" header value of the receiver system from Administrativ Adgang. */
	DIGITAL_POST_AUTH_HEADER: z.string().min(1),
	/** Not below one minute: the API's rate limits are not known yet. */
	DIGITAL_POST_POLL_INTERVAL_MS: z.coerce
		.number()
		.int()
		.min(60_000)
		.max(3_600_000)
		.default(600_000),
})

export interface DigitalPostConfig {
	base: URL
	certPath: string
	keyPath: string
	authHeader: string
	intervalMs: number
}

export function readDigitalPostConfig(env: NodeJS.ProcessEnv = process.env): DigitalPostConfig {
	const parsed = schema.parse(env)
	return {
		base: resolveBase(parsed.DIGITAL_POST_BASE_URL),
		certPath: parsed.DIGITAL_POST_CERT_PATH,
		keyPath: parsed.DIGITAL_POST_KEY_PATH,
		authHeader: parsed.DIGITAL_POST_AUTH_HEADER,
		intervalMs: parsed.DIGITAL_POST_POLL_INTERVAL_MS,
	}
}
