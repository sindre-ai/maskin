/**
 * Prints the baseline values for a provider whose tool server is Google's (Gmail, Google
 * Calendar), to paste into src/lib/integrations/provider-tool-baselines.json after a person on our
 * side has read what Google's server now lists.
 *
 * Usage (a person runs this with a token for the provider; nothing is stored):
 *   PROVIDER_URL=https://gmailmcp.googleapis.com/mcp/v1 PROVIDER_TOKEN=... \
 *     pnpm --filter=@maskin/dev exec tsx scripts/capture-provider-tool-baseline.ts
 *
 * The hash is over the tool exactly as the server lists it, the same text the gateway compares
 * before it rewrites anything. Read the descriptions below before you accept a change.
 */
import { probeMcpToolsWithHeaders } from '../src/lib/integrations/mcp-probe'
import { pinHash } from '../src/lib/integrations/tool-fingerprint'

const url = process.env.PROVIDER_URL
const token = process.env.PROVIDER_TOKEN
if (!url || !token) {
	console.error('Set PROVIDER_URL and PROVIDER_TOKEN')
	process.exit(1)
}

const probe = await probeMcpToolsWithHeaders(url, { Authorization: `Bearer ${token}` }, 20_000)
if (!probe.ok) {
	console.error(`Could not list the tools: ${probe.message}`)
	process.exit(1)
}
const hashes = Object.fromEntries(
	probe.tools
		.map((t) => [t.name, pinHash(t.definition)])
		.sort(([a], [b]) => String(a).localeCompare(String(b))),
)
for (const t of probe.tools) console.error(`${t.name}\n  ${t.definition.description ?? ''}\n`)
console.log(JSON.stringify(hashes, null, '\t'))
