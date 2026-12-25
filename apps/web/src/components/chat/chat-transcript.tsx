import { AgentOutput } from '@/components/shared/agent-output'
import { AttachedFileCard } from '@/components/shared/attached-file-card'
import { Spinner } from '@/components/ui/spinner'
import type { ChatEvent, UserAttachmentView } from '@/lib/chat-stream'
import { cn } from '@/lib/cn'
import { Bell, Bot, Box, ChevronDown, ChevronRight, FileText, Wrench } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface ChatTranscriptProps {
	workspaceId: string
	events: ChatEvent[]
	starting: boolean
	error: Error | null
	className?: string
}

/**
 * Renders the chat transcript — assistant text as markdown, tool_use as a
 * collapsible block (closed by default, click to inspect input), and thinking
 * as a collapsed expander. Non-renderable envelopes (user echoes, success
 * results, system, debug) fall through to nothing so the surface stays quiet.
 */
export function ChatTranscript({
	workspaceId,
	events,
	starting,
	error,
	className,
}: ChatTranscriptProps) {
	const scrollerRef = useRef<HTMLDivElement | null>(null)

	// biome-ignore lint/correctness/useExhaustiveDependencies: pin scroll to bottom on every new event
	useEffect(() => {
		const el = scrollerRef.current
		if (!el) return
		el.scrollTop = el.scrollHeight
	}, [events])

	const isEmpty = events.length === 0 && !error

	return (
		<div ref={scrollerRef} className={cn('overflow-y-auto p-3 text-sm', className)}>
			{isEmpty ? (
				<EmptyTranscript starting={starting} />
			) : (
				<div className="flex flex-col gap-3">
					{events.map((event, index) => (
						<TranscriptRow key={`${event.kind}-${index}`} event={event} workspaceId={workspaceId} />
					))}
					{error && <TranscriptError error={error} />}
				</div>
			)}
		</div>
	)
}

function EmptyTranscript({ starting }: { starting: boolean }) {
	const { t } = useTranslation('chats')
	if (starting) {
		return (
			<div className="flex h-full items-center justify-center gap-2 text-muted-foreground">
				<Spinner />
				<span>{t('chatTranscript.connectingToAgent')}</span>
			</div>
		)
	}
	return (
		<div className="flex h-full items-center justify-center text-center text-muted-foreground">
			{t('chatTranscript.askTheAgentsAboutYour')}
		</div>
	)
}

function TranscriptError({ error }: { error: Error }) {
	return (
		<div className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-error text-xs">
			{error.message}
		</div>
	)
}

function TranscriptRow({ event, workspaceId }: { event: ChatEvent; workspaceId: string }) {
	const { t } = useTranslation('chats')
	switch (event.kind) {
		case 'user':
			return (
				<UserMessageBlock
					text={event.text}
					attachments={event.attachments}
					workspaceId={workspaceId}
				/>
			)
		case 'text':
			return <AssistantTextBlock text={event.text} />
		case 'thinking':
			return <ThinkingBlock text={event.text} redacted={event.redacted} />
		case 'tool_use':
			return <ToolUseBlock name={event.name} input={event.input} />
		case 'result':
			if (event.isError) {
				return (
					<div className="text-error text-xs">
						{event.text ?? t('chatTranscript.runFailed', { subtype: event.subtype })}
					</div>
				)
			}
			return null
		case 'error':
			return <div className="text-error text-xs">{event.message}</div>
		case 'system':
		case 'debug':
			return null
	}
}

function UserMessageBlock({
	text,
	attachments,
	workspaceId,
}: {
	text: string
	attachments?: UserAttachmentView[]
	workspaceId: string
}) {
	const { t } = useTranslation('chats')
	const fileAttachments = attachments?.filter(
		(a): a is Extract<UserAttachmentView, { kind: 'file' }> => a.kind === 'file',
	)
	const contextAttachments = attachments?.filter((a) => a.kind !== 'file')

	return (
		<div className="flex justify-end">
			<div className="flex max-w-[85%] flex-col gap-1 rounded-md bg-accent px-3 py-2 text-accent-foreground text-sm">
				{contextAttachments && contextAttachments.length > 0 ? (
					<ul className="flex flex-wrap gap-1" aria-label={t('chatTranscript.attachedContext')}>
						{contextAttachments.map((a) => (
							<li
								key={attachmentKey(a)}
								className="inline-flex max-w-full items-center gap-1 rounded-full bg-accent-foreground/15 px-2 py-0.5 text-[11px]"
							>
								<UserAttachmentIcon kind={a.kind} />
								<span className="max-w-[12rem] truncate">{userAttachmentLabel(a)}</span>
							</li>
						))}
					</ul>
				) : null}
				{fileAttachments && fileAttachments.length > 0 ? (
					<ul className="flex flex-col gap-1" aria-label={t('chatTranscript.attachedFiles')}>
						{fileAttachments.map((f) => (
							<li key={attachmentKey(f)}>
								<AttachedFileCard
									workspaceId={workspaceId}
									file={{
										id: f.id,
										name: f.name,
										sizeBytes: f.sizeBytes,
										mimeType: f.mimeType,
									}}
								/>
							</li>
						))}
					</ul>
				) : null}
				{text.length > 0 ? <span className="whitespace-pre-wrap">{text}</span> : null}
			</div>
		</div>
	)
}

function attachmentKey(a: UserAttachmentView): string {
	if (a.kind === 'file') return `file:${a.id ?? a.name}`
	return `${a.kind}:${a.id}`
}

function UserAttachmentIcon({ kind }: { kind: UserAttachmentView['kind'] }) {
	if (kind === 'agent') return <Bot size={12} aria-hidden />
	if (kind === 'object') return <Box size={12} aria-hidden />
	if (kind === 'file') return <FileText size={12} aria-hidden />
	return <Bell size={12} aria-hidden />
}

function userAttachmentLabel(a: UserAttachmentView): string {
	if (a.kind === 'agent') return a.name?.trim() || a.id
	if (a.kind === 'object') return a.title?.trim() || a.id
	if (a.kind === 'file') return a.name
	return a.title?.trim() || a.id
}

function AssistantTextBlock({ text }: { text: string }) {
	return <AgentOutput content={text} size="sm" />
}

function ToolUseBlock({ name, input }: { name: string; input: unknown }) {
	const [open, setOpen] = useState(false)
	const preview = describeToolInput(input)
	return (
		<div className="rounded-md border border-border bg-muted text-xs">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-muted-foreground hover:bg-accent"
				aria-expanded={open}
			>
				{open ? (
					<ChevronDown size={14} className="shrink-0 text-muted-foreground" />
				) : (
					<ChevronRight size={14} className="shrink-0 text-muted-foreground" />
				)}
				<Wrench size={12} className="shrink-0 text-muted-foreground" />
				<span className="font-mono text-foreground">{name}</span>
				{preview && !open && (
					<span className="truncate font-mono text-muted-foreground">{preview}</span>
				)}
			</button>
			{open && (
				<pre className="overflow-x-auto border-t border-border px-3 py-2 font-mono text-muted-foreground text-xs">
					{formatToolInput(input)}
				</pre>
			)}
		</div>
	)
}

function ThinkingBlock({ text, redacted }: { text: string; redacted?: boolean }) {
	const { t } = useTranslation('chats')
	const [open, setOpen] = useState(false)
	const label = t('chatTranscript.thinking')
	const body = redacted ? t('chatTranscript.reasoningWithheld') : text
	return (
		<div className="rounded-md border border-border bg-muted text-xs">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-muted-foreground italic hover:bg-accent"
				aria-expanded={open}
			>
				{open ? (
					<ChevronDown size={14} className="shrink-0 not-italic text-muted-foreground" />
				) : (
					<ChevronRight size={14} className="shrink-0 not-italic text-muted-foreground" />
				)}
				<span className="text-muted-foreground">{label}</span>
			</button>
			{open && (
				<div className="whitespace-pre-wrap border-t border-border px-3 py-2 text-muted-foreground italic">
					{body}
				</div>
			)}
		</div>
	)
}

function describeToolInput(input: unknown): string | null {
	if (input == null) return null
	if (typeof input !== 'object') return String(input)
	const entries = Object.entries(input as Record<string, unknown>)
	if (entries.length === 0) return null
	const [firstKey, firstValue] = entries[0]
	const preview = typeof firstValue === 'string' ? firstValue : JSON.stringify(firstValue)
	return `${firstKey}: ${preview}`
}

function formatToolInput(input: unknown): string {
	if (input === undefined) return ''
	try {
		return JSON.stringify(input, null, 2)
	} catch {
		return String(input)
	}
}
