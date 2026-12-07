/**
 * robots.txt, read the way the standard describes: the group for our own name wins over the
 * group for everyone, the longest matching rule wins, and Allow wins a tie. An empty Disallow
 * allows everything.
 */

export const ROBOTS_AGENT = 'maskin-web-front-door'

export interface Robots {
	allows(pathAndQuery: string): boolean
}

interface Rule {
	allow: boolean
	pattern: string
	regex: RegExp
}

const MAX_BYTES = 500_000

function toRegex(pattern: string): RegExp {
	const anchored = pattern.endsWith('$')
	const body = (anchored ? pattern.slice(0, -1) : pattern)
		.split('*')
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
		.join('.*')
	return new RegExp(`^${body}${anchored ? '$' : ''}`)
}

export const allowAll: Robots = { allows: () => true }
export const denyAll: Robots = { allows: () => false }

export function parseRobots(text: string): Robots {
	const specific: Rule[] = []
	const general: Rule[] = []
	let agents: string[] = []
	let inRules = false
	for (const raw of text.slice(0, MAX_BYTES).split(/\r?\n/)) {
		const line = raw.replace(/#.*/, '').trim()
		const colon = line.indexOf(':')
		if (colon < 0) continue
		const key = line.slice(0, colon).trim().toLowerCase()
		const value = line.slice(colon + 1).trim()
		if (key === 'user-agent') {
			if (inRules) {
				agents = []
				inRules = false
			}
			agents.push(value.toLowerCase())
		} else if (key === 'allow' || key === 'disallow') {
			inRules = true
			if (!value) continue
			const rule = { allow: key === 'allow', pattern: value, regex: toRegex(value) }
			if (agents.some((a) => a !== '*' && ROBOTS_AGENT.includes(a))) specific.push(rule)
			if (agents.includes('*')) general.push(rule)
		}
	}
	const rules = specific.length > 0 ? specific : general
	return {
		allows(pathAndQuery) {
			let best: Rule | null = null
			for (const rule of rules) {
				if (!rule.regex.test(pathAndQuery)) continue
				if (
					!best ||
					rule.pattern.length > best.pattern.length ||
					(rule.pattern.length === best.pattern.length && rule.allow)
				)
					best = rule
			}
			return best ? best.allow : true
		},
	}
}
