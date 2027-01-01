import { ChatGptTabPanel, useChatGptConnected } from '@/components/settings/chatgpt-connection'
import { ClaudeTabPanel, useClaudeConnected } from '@/components/settings/claude-connection'
import { Steps } from '@/components/settings/mcp-steps'
import { CodeBlock } from '@/components/shared/code-block'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { trackEvent } from '@/lib/analytics'
import { getApiKey } from '@/lib/auth'
import i18n from '@/lib/i18n'
import { TriangleAlert } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

type PanelTab = 'claude-code' | 'cursor' | 'vscode' | 'claude-desktop' | 'other'

// The Claude tab, then the ChatGPT tab, sit in front of these.
type TabValue = 'claude' | 'chatgpt' | PanelTab

const tabs: PanelTab[] = ['claude-code', 'cursor', 'vscode', 'claude-desktop', 'other']

// App names stay as they are; only the catch-all tab is a word of ours.
function tabLabel(tab: PanelTab): string {
	switch (tab) {
		case 'claude-code':
			return 'Claude Code'
		case 'cursor':
			return 'Cursor'
		case 'vscode':
			return 'VS Code'
		case 'claude-desktop':
			return 'Claude Desktop'
		case 'other':
			return i18n.t('area:tools.mcp.tab_other')
	}
}

const KEY_PLACEHOLDER = '<API_KEY>'

function getMcpUrl() {
	return `${window.location.origin}/mcp`
}

function buildHeaders(apiKey: string, workspaceId: string) {
	return { Authorization: `Bearer ${apiKey}`, 'X-Workspace-Id': workspaceId }
}

/** Cursor install link: the server entry as JSON, base64-encoded in the config parameter. */
function buildCursorLink(mcpUrl: string, apiKey: string, workspaceId: string) {
	const config = JSON.stringify({ url: mcpUrl, headers: buildHeaders(apiKey, workspaceId) })
	return `cursor://anysphere.cursor-deeplink/mcp/install?name=maskin&config=${btoa(config)}`
}

/** VS Code install link: the server entry (with its name) as URL-encoded JSON. */
function buildVsCodeLink(mcpUrl: string, apiKey: string, workspaceId: string) {
	const config = JSON.stringify({
		name: 'maskin',
		type: 'http',
		url: mcpUrl,
		headers: buildHeaders(apiKey, workspaceId),
	})
	return `vscode:mcp/install?${encodeURIComponent(config)}`
}

interface Block {
	label: string
	fileName?: boolean
	text: string
	/** True when the text holds the API key: Copy is off without a key, and the toast says so. */
	holdsKey: boolean
}

interface Panel {
	steps: string[]
	add?: { label: string; buildLink: (apiKey: string) => string }
	blocks: Block[]
	note?: string
}

function buildPanels(mcpUrl: string, apiKey: string, workspaceId: string) {
	const headers = buildHeaders(apiKey, workspaceId)
	const headerArgs = [
		'--header',
		`Authorization: ${headers.Authorization}`,
		'--header',
		`X-Workspace-Id: ${workspaceId}`,
	]
	const json = (value: unknown) => JSON.stringify(value, null, 2)

	const panels: Record<PanelTab, Panel> = {
		'claude-code': {
			steps: [i18n.t('area:tools.mcp.cc_step1'), i18n.t('area:tools.mcp.cc_step2')],
			blocks: [
				{
					label: i18n.t('area:tools.mcp.terminal'),
					text: `claude mcp add --transport http maskin ${mcpUrl} --header "Authorization: ${headers.Authorization}" --header "X-Workspace-Id: ${workspaceId}"`,
					holdsKey: true,
				},
			],
			note: i18n.t('area:tools.mcp.cc_note'),
		},
		cursor: {
			steps: [i18n.t('area:tools.mcp.cursor_step1'), i18n.t('area:tools.mcp.cursor_step2')],
			add: {
				label: i18n.t('area:tools.mcp.add_to_app', { app: 'Cursor' }),
				buildLink: (key) => buildCursorLink(mcpUrl, key, workspaceId),
			},
			blocks: [
				{
					label: '~/.cursor/mcp.json',
					fileName: true,
					text: json({ mcpServers: { maskin: { url: mcpUrl, headers } } }),
					holdsKey: true,
				},
			],
		},
		vscode: {
			steps: [i18n.t('area:tools.mcp.vscode_step1'), i18n.t('area:tools.mcp.vscode_step2')],
			add: {
				label: i18n.t('area:tools.mcp.add_to_app', { app: 'VS Code' }),
				buildLink: (key) => buildVsCodeLink(mcpUrl, key, workspaceId),
			},
			blocks: [
				{
					label: i18n.t('area:tools.mcp.terminal'),
					text: `code --add-mcp '${JSON.stringify({ name: 'maskin', type: 'http', url: mcpUrl, headers })}'`,
					holdsKey: true,
				},
			],
			note: i18n.t('area:tools.mcp.vscode_note'),
		},
		'claude-desktop': {
			steps: [i18n.t('area:tools.mcp.desktop_step1'), i18n.t('area:tools.mcp.desktop_step2')],
			blocks: [
				{
					label: 'claude_desktop_config.json',
					fileName: true,
					text: json({
						mcpServers: {
							maskin: { command: 'npx', args: ['-y', 'mcp-remote', mcpUrl, ...headerArgs] },
						},
					}),
					holdsKey: true,
				},
			],
			note: i18n.t('area:tools.mcp.desktop_note'),
		},
		other: {
			steps: [
				i18n.t('area:tools.mcp.other_step1'),
				i18n.t('area:tools.mcp.other_step2'),
				i18n.t('area:tools.mcp.other_step3'),
			],
			blocks: [
				{ label: i18n.t('area:tools.mcp.server_url'), text: mcpUrl, holdsKey: false },
				{
					label: i18n.t('area:tools.mcp.headers'),
					text: `Authorization: ${headers.Authorization}\nX-Workspace-Id: ${workspaceId}`,
					holdsKey: true,
				},
			],
			note: i18n.t('area:tools.mcp.other_note'),
		},
	}
	return panels
}

function NoKeyNotice() {
	const { t } = useTranslation('area')
	return (
		<div
			role="alert"
			className="flex items-start gap-2.5 rounded-lg border border-ask-border bg-ask-surface px-3.5 py-3 text-[12.5px] leading-[1.55] text-foreground"
		>
			<TriangleAlert size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
			<span>{t('tools.mcp.no_key')}</span>
		</div>
	)
}

export function McpConnectionSection({ workspaceId }: { workspaceId: string }) {
	const { t } = useTranslation('area')
	// The Claude tab lists only Claude connections and ChatGPT gets its own.
	const claudeConnected = useClaudeConnected()
	const chatGptConnected = useChatGptConnected()
	const [chosenTab, setChosenTab] = useState<TabValue | null>(null)
	const listRef = useRef<HTMLDivElement>(null)

	// The Claude tab opens first, until the person picks another.
	const activeTab: TabValue = chosenTab ?? 'claude'

	// getApiKey is read on each render and again at click time for the install links, so the
	// key is never held in state and never rendered into an href.
	const storedKey = getApiKey()
	const hasKey = !!storedKey
	const mcpUrl = getMcpUrl()
	const panels = buildPanels(mcpUrl, storedKey ?? KEY_PLACEHOLDER, workspaceId)
	const panel = activeTab === 'claude' || activeTab === 'chatgpt' ? null : panels[activeTab]

	// On a narrow screen the strip scrolls; keep the selected tab in view so the next one peeks out.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the active tab changes
	useEffect(() => {
		listRef.current
			?.querySelector('[data-state="active"]')
			?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
	}, [activeTab])

	const handleAdd = () => {
		const key = getApiKey()
		if (!key || !panel?.add) return
		trackEvent('mcp_add_click', { tab: activeTab })
		window.location.assign(panel.add.buildLink(key))
	}

	return (
		<div className="w-full max-w-[1000px]">
			<h2 className="text-lg font-semibold tracking-tight">{t('tools.mcp.title')}</h2>
			<p className="mt-1 text-sm text-muted-foreground">{t('tools.mcp.subtitle')}</p>

			<div className="settings-label mt-6 mb-2">{t('tools.mcp.add_to_your_app')}</div>
			<div className="overflow-hidden rounded-xl border border-border">
				<Tabs value={activeTab} onValueChange={(v) => setChosenTab(v as TabValue)}>
					<TabsList
						ref={listRef}
						variant="line"
						aria-label={t('tools.mcp.app_aria')}
						className="px-2"
					>
						<TabsTrigger value="claude">
							Claude
							<span
								className={
									claudeConnected
										? 'eyebrow ml-1.5 rounded bg-status-live-bg px-1.5 py-0.5 text-status-live-text!'
										: 'eyebrow ml-1.5 rounded bg-brand-subtle px-1.5 py-0.5 text-brand-subtle-foreground!'
								}
							>
								{claudeConnected ? t('tools.mcp.connected') : t('tools.mcp.sign_in')}
							</span>
						</TabsTrigger>
						<TabsTrigger value="chatgpt">
							ChatGPT
							<span
								className={
									chatGptConnected
										? 'eyebrow ml-1.5 rounded bg-status-live-bg px-1.5 py-0.5 text-status-live-text!'
										: 'eyebrow ml-1.5 rounded bg-brand-subtle px-1.5 py-0.5 text-brand-subtle-foreground!'
								}
							>
								{chatGptConnected ? t('tools.mcp.connected') : t('tools.mcp.sign_in')}
							</span>
						</TabsTrigger>
						{tabs.map((tab) => (
							<TabsTrigger key={tab} value={tab}>
								{tabLabel(tab)}
							</TabsTrigger>
						))}
					</TabsList>
					<TabsContent value={activeTab} className="mt-0 space-y-4 p-4">
						{activeTab === 'chatgpt' ? (
							<ChatGptTabPanel mcpUrl={mcpUrl} />
						) : panel === null ? (
							<ClaudeTabPanel mcpUrl={mcpUrl} />
						) : (
							<>
								{!hasKey && <NoKeyNotice />}
								<Steps steps={panel.steps} />
								{panel.add && (
									<Button type="button" disabled={!hasKey} onClick={handleAdd}>
										{panel.add.label}
									</Button>
								)}
								{panel.blocks.map((block) => (
									<CodeBlock
										key={block.label}
										label={block.label}
										fileName={block.fileName}
										text={block.text}
										toastMessage={
											block.holdsKey
												? t('tools.mcp.copied_with_key')
												: t('tools.mcp.server_url_copied')
										}
										copyDisabled={block.holdsKey && !hasKey}
										onCopy={() => trackEvent('mcp_copy', { tab: activeTab })}
									/>
								))}
								{panel.note && <p className="text-xs text-muted-foreground">{panel.note}</p>}
							</>
						)}
					</TabsContent>
				</Tabs>
			</div>
		</div>
	)
}
