import type { Database } from '@maskin/db'
import type { StorageProvider } from '@maskin/storage'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { logger } from '../../../logger'
import { getCredential } from '../../lookup'
import { readContextFor } from '../../read-context'
import {
	type MetaCredentials,
	type MetaTokenKind,
	daysLeft,
	parseMetaCredentials,
} from './credentials'
import { META_GRAPH_HOST, META_GRAPH_VERSION } from './graph'
import { registerPeopleTools } from './people-tools'
import { registerPublishTools } from './publish-tools'
import { registerReplyTools } from './reply-tools'
import { type MetaToolContext, type MetaToolOutcome, ok, refused, runMetaTool } from './tool-call'

/**
 * In-process MCP server for Meta, served over Streamable HTTP at /api/integrations/meta/mcp
 * (routes/integrations-meta-mcp.ts), gated per agent with toolGateFor. Sibling of Deepdots.
 *
 * The tokens are read here, on the server: getCredential first (access check plus one audit row,
 * attributed to the calling agent). They never reach a session. Every tool body runs through
 * runMetaTool (tool-call.ts), which fires integration_tool_called once per call.
 *
 * Tool modules are added in their own files and registered below: publishing, replies, and the
 * people-and-assets tools on the admin token. This file holds what they share.
 */
export interface MetaMcpContext extends MetaToolContext {
	db: Database
	/** Overridable in tests. */
	loadCredentials?: () => Promise<MetaCredentials>
	/** Overridable in tests. */
	fetchImpl?: typeof fetch
	/** File storage, to make addresses Meta can fetch for the files of a post. */
	storage?: Pick<StorageProvider, 'presignDownload'>
	/** How long to wait between checks of an Instagram media container, and in total. Tests set these. */
	sleep?: (ms: number) => Promise<void>
	pollMs?: number
	maxWaitMs?: number
	/** When the customer last wrote on a channel. Left out, our events and then Meta are asked. */
	lastCustomerMessage?: (
		channel: 'messenger' | 'instagram' | 'whatsapp',
		recipient: string,
	) => Promise<Date | null>
}

export type TokenResult =
	| { ok: true; credentials: MetaCredentials; token: string }
	| { ok: false; outcome: MetaToolOutcome }

/**
 * The token a tool needs: system for posting, comments and messages, admin only for people and
 * assets. Or a refusal that says what to do, so a tool body returns it as it is.
 */
export async function metaToken(ctx: MetaMcpContext, kind: MetaTokenKind): Promise<TokenResult> {
	if (!ctx.integrationId && !ctx.loadCredentials) {
		return {
			ok: false,
			outcome: refused('NOT_CONNECTED', 'Meta is not connected in this workspace.'),
		}
	}
	try {
		const credentials = ctx.loadCredentials
			? await ctx.loadCredentials()
			: await defaultLoadCredentials(ctx)
		const token = credentials[kind]
		const left = daysLeft(token)
		if (left !== null && left < 0) {
			return {
				ok: false,
				outcome: refused(
					'TOKEN_EXPIRED',
					`The Meta ${kind === 'admin' ? 'admin ' : ''}token has expired. Ask a person to reconnect Meta under Settings, Integrations. Do not retry.`,
				),
			}
		}
		return { ok: true, credentials, token: token.token }
	} catch (err) {
		logger.warn('Meta MCP could not read the connection', {
			workspaceId: ctx.workspaceId,
			error: err instanceof Error ? err.name : 'unknown',
		})
		return {
			ok: false,
			outcome: refused(
				'CONNECTION_UNAVAILABLE',
				'Could not read the Meta connection. This may be temporary; if it keeps happening the connection needs attention.',
			),
		}
	}
}

async function defaultLoadCredentials(ctx: MetaMcpContext): Promise<MetaCredentials> {
	if (!ctx.integrationId) throw new Error('no integration')
	const credential = await getCredential(
		ctx.db,
		ctx.workspaceId,
		ctx.integrationId,
		readContextFor(ctx.actorId, new URL(META_GRAPH_HOST).host),
	)
	const parsed = parseMetaCredentials(JSON.parse(credential.value))
	if (!parsed) throw new Error('malformed')
	return parsed
}

export function createMetaMcpServer(
	ctx: MetaMcpContext,
	/** Called before any tool is registered, e.g. to gate tools on the caller's access. */
	onServer?: (server: McpServer) => void,
): McpServer {
	const server = new McpServer(
		{ name: 'maskin-meta', version: '0.1.0' },
		{ capabilities: { tools: {} } },
	)
	onServer?.(server)

	server.registerTool(
		'meta_connection_status',
		{
			description:
				'Check the Meta connection: whether it is connected, when each token lapses and which Graph version the tools use. Read only. Never returns a token.',
			inputSchema: {},
			annotations: { readOnlyHint: true },
		},
		async () =>
			runMetaTool(ctx, 'meta_connection_status', async () => {
				const loaded = await metaToken(ctx, 'system')
				if (!loaded.ok) return loaded.outcome
				const { credentials } = loaded
				const view = (kind: MetaTokenKind) => ({
					expires_at: credentials[kind].expiresAt
						? new Date(credentials[kind].expiresAt).toISOString()
						: null,
					days_left: daysLeft(credentials[kind]),
				})
				return ok({
					connected: true,
					graph_version: META_GRAPH_VERSION,
					system_token: view('system'),
					admin_token: view('admin'),
				})
			}),
	)

	registerPeopleTools(server, ctx)
	registerPublishTools(server, ctx)
	registerReplyTools(server, ctx)
	return server
}
