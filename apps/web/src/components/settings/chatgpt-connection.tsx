import {
	ConnectionList,
	filterGrants,
	sortNewestFirst,
} from '@/components/settings/claude-connection'
import { Steps } from '@/components/settings/mcp-steps'
import { CodeBlock } from '@/components/shared/code-block'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { useOauthGrants } from '@/hooks/use-oauth'
import { trackEvent } from '@/lib/analytics'
import { MCP_OAUTH_CHATGPT_CLIENT_ID } from '@maskin/shared'
import { TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'

// The ChatGPT tab of Settings > MCP: the server URL, the steps for adding it as a custom MCP server in
// ChatGPT, and the list of ChatGPT connections with Disconnect (docs/reference/mcp-oauth.md). The grants
// list is the one the Claude tab reads, narrowed to ChatGPT's pinned client.

/** What the tab strip needs: whether the ChatGPT tab reads Connected. */
export function useChatGptConnected() {
	const grants = useOauthGrants()
	return filterGrants(grants.data, MCP_OAUTH_CHATGPT_CLIENT_ID).length > 0
}

function ChatGptNotice({ onRetry }: { onRetry: () => void }) {
	const { t } = useTranslation('area')
	return (
		<div
			role="alert"
			className="flex items-start gap-2.5 rounded-lg border border-ask-border bg-ask-surface px-3.5 py-3 text-[12.5px] leading-[1.55] text-foreground"
		>
			<TriangleAlert size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
			<span className="min-w-0 flex-1">{t('tools.mcp.check_failed', { app: 'ChatGPT' })}</span>
			<Button type="button" variant="outline" size="xs" onClick={onRetry}>
				{t('shared:action.retry')}
			</Button>
		</div>
	)
}

export function ChatGptTabPanel({ mcpUrl }: { mcpUrl: string }) {
	const { t } = useTranslation('area')
	const grants = useOauthGrants()

	if (grants.isPending) {
		return (
			<div className="space-y-3">
				<output className="sr-only">{t('tools.mcp.checking')}</output>
				<Skeleton className="h-16 w-full" />
			</div>
		)
	}

	const rows = sortNewestFirst(filterGrants(grants.data, MCP_OAUTH_CHATGPT_CLIENT_ID))
	if (rows.length > 0) {
		return <ConnectionList rows={rows} appName="ChatGPT" />
	}

	return (
		<div className="space-y-4">
			{grants.isError && <ChatGptNotice onRetry={() => grants.refetch()} />}
			<Steps
				steps={[
					t('tools.mcp.chatgpt_step1'),
					t('tools.mcp.chatgpt_step2'),
					t('tools.mcp.chatgpt_step3'),
					t('tools.mcp.chatgpt_step4'),
				]}
			/>
			<CodeBlock
				label={t('tools.mcp.server_url')}
				text={mcpUrl}
				toastMessage={t('tools.mcp.server_url_copied')}
				onCopy={() => trackEvent('mcp_copy', { tab: 'chatgpt' })}
			/>
			<p className="text-xs text-muted-foreground">{t('tools.mcp.chatgpt_no_key')}</p>
			<p className="text-xs text-muted-foreground">{t('tools.mcp.chatgpt_not_allowed')}</p>
		</div>
	)
}
