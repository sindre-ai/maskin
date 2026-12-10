/**
 * The off switch for outsiders. Unset or anything but true/1 means off: strangers cannot use
 * the connector, and the two firm lookups stay refused for every connected Claude or ChatGPT
 * client, exactly as before. Members and agents inside a workspace are not affected by it.
 *
 * Turned on only by a person, after the register terms ruling and the value test (see the
 * part B spec). Read on every request so a restart with the value changed is the whole rollout.
 */
export function isOutsiderAccessEnabled(
	raw: string | undefined = process.env.MASKIN_OUTSIDER_ACCESS_ENABLED,
): boolean {
	const value = raw?.trim().toLowerCase()
	return value === 'true' || value === '1'
}
