import { AgentSectionHeading } from '@/components/agents/agent-section-heading'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { Textarea } from '@/components/ui/textarea'
import { useUpdateActor } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import type { ActorResponse } from '@/lib/api'
import { errorSentence } from '@/lib/error-sentence'
import i18n from '@/lib/i18n'
import { useWorkspace } from '@/lib/workspace-context'
import { viewerReadOnlyMessage } from '@/lib/workspace-role'
import { Link } from '@tanstack/react-router'
import { AlertTriangle, ChevronDown, ChevronUp } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

/** Paragraphs shown before the prompt collapses (mockup 2502–2504). */
const COLLAPSED_PARAGRAPHS = 2

function splitParagraphs(prompt: string): string[] {
	return prompt
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter(Boolean)
}

/** "N paragraphs · N words" for the modal's meta line (mockup 3089). */
export function describeDraft(draft: string): string {
	const paragraphs = splitParagraphs(draft).length
	const words = draft.trim() ? draft.trim().split(/\s+/).length : 0
	return i18n.t('agents:agentInstructions.draftMeta', {
		paragraphs: i18n.t('agents:agentInstructions.paragraphs', { count: paragraphs }),
		words: i18n.t('agents:agentInstructions.words', { count: words }),
	})
}

export function AgentInstructionsSection({
	agent,
	title,
}: {
	agent: ActorResponse
	/** The section's heading. The simpler page calls it System prompt. */
	title?: string
}) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const [open, setOpen] = useState(false)
	const [expanded, setExpanded] = useState(false)
	const canWrite = useCanWrite()
	const prompt = agent.system_prompt?.trim() ?? ''

	const paragraphs = useMemo(() => splitParagraphs(prompt), [prompt])
	const lineCount = prompt ? prompt.split('\n').length : 0
	// A long system prompt otherwise pushes every following section off screen.
	const isTruncatable = paragraphs.length > COLLAPSED_PARAGRAPHS
	const shown = expanded || !isTruncatable ? paragraphs : paragraphs.slice(0, COLLAPSED_PARAGRAPHS)

	return (
		<section aria-labelledby="agent-instructions-heading" className="flex flex-col gap-2.5">
			<AgentSectionHeading
				id="agent-instructions-heading"
				title={title ?? t('agentInstructions.title')}
				action={
					<div className="flex items-center gap-1">
						<ViewerTooltip>
							<Button
								variant="ghost"
								size="sm"
								className="h-7 shrink-0 px-2 text-[13px] font-semibold text-muted-foreground hover:text-foreground"
								disabled={!canWrite}
								onClick={() => setOpen(true)}
							>
								{t('shared:action.edit')}
							</Button>
						</ViewerTooltip>
						{/* v3: instructions are changed by telling the agent in chat. */}
						<Link
							to="/$workspaceId/chats/new"
							params={{ workspaceId }}
							search={{
								agentId: agent.id,
								agentName: agent.name,
								text: t('agentInstructions.changePrompt'),
							}}
							className="px-2 text-[13px] font-semibold text-brand hover:text-brand-hover"
						>
							{t('agentInstructions.changeInChat')}
						</Link>
					</div>
				}
			/>
			<div className="rounded-xl border border-border bg-background px-4 py-3.5 text-[15px] leading-normal text-foreground">
				{prompt ? (
					<div className="flex flex-col gap-2.5">
						{shown.map((paragraph, i) => (
							// Paragraph order is the content's identity here — the prompt has
							// no per-paragraph key.
							// biome-ignore lint/suspicious/noArrayIndexKey: paragraphs are positional
							<p key={i} className="whitespace-pre-wrap">
								{paragraph}
							</p>
						))}
						{isTruncatable && (
							<Button
								variant="ghost"
								size="sm"
								className="h-7 w-fit px-2 text-[11.5px] font-medium text-muted-foreground hover:text-foreground"
								aria-expanded={expanded}
								onClick={() => setExpanded((v) => !v)}
							>
								{expanded
									? t('agentInstructions.showLess')
									: t('agentInstructions.showAllLines', { lines: lineCount })}
								{expanded ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
							</Button>
						)}
					</div>
				) : (
					<span className="italic text-muted-foreground">{t('agentInstructions.empty')}</span>
				)}
			</div>
			<AgentInstructionsEditModal agent={agent} open={open} onOpenChange={setOpen} />
		</section>
	)
}

interface EditModalProps {
	agent: ActorResponse
	open: boolean
	onOpenChange: (open: boolean) => void
}

export function AgentInstructionsEditModal({ agent, open, onOpenChange }: EditModalProps) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const updateActor = useUpdateActor(workspaceId)
	const canWrite = useCanWrite()
	const saved = agent.system_prompt ?? ''
	const [draft, setDraft] = useState(saved)

	useEffect(() => {
		if (open) setDraft(saved)
	}, [open, saved])

	const isDirty = draft !== saved

	const handleSave = () => {
		if (!canWrite) return
		if (!isDirty) {
			onOpenChange(false)
			return
		}
		updateActor.mutate(
			{ id: agent.id, data: { system_prompt: draft } },
			{
				onSuccess: () => {
					toast.success(t('agentInstructions.saved'))
					onOpenChange(false)
				},
				onError: (err) =>
					toast.error(errorSentence(err, t('agentInstructions.saveFailed', { name: agent.name }))),
			},
		)
	}

	return (
		<ResponsiveDialog open={open} onOpenChange={onOpenChange}>
			<ResponsiveDialogContent className="flex max-h-[85dvh] flex-col gap-0 p-0 shadow-xl sm:max-w-2xl sm:rounded-2xl">
				<ResponsiveDialogHeader className="flex flex-row items-center gap-3 border-b border-border px-6 py-4 text-left">
					<ActorAvatar
						name={agent.name}
						type={agent.type}
						size="md"
						className="h-10 w-10"
						id={agent.id}
					/>
					<div className="flex min-w-0 flex-1 flex-col">
						<ResponsiveDialogTitle className="truncate text-base font-semibold">
							{t('agentInstructions.title')}
						</ResponsiveDialogTitle>
						<ResponsiveDialogDescription className="truncate text-xs text-muted-foreground">
							{t('agentInstructions.systemPromptLine', { name: agent.name })}
						</ResponsiveDialogDescription>
					</div>
					{/* There is no stored "default" prompt to diff against, so this badge
					    reports what it can actually know: there are unsaved changes. */}
					{isDirty && (
						<Badge
							variant="outline"
							className="border-warning/40 bg-warning/10 font-mono text-[10px] font-bold uppercase tracking-widest text-warning"
						>
							{t('agentInstructions.unsaved')}
						</Badge>
					)}
				</ResponsiveDialogHeader>

				<div className="flex-1 overflow-y-auto px-6 py-4">
					<Textarea
						aria-label={t('agentInstructions.systemPrompt')}
						value={draft}
						onChange={(e) => setDraft(e.target.value)}
						disabled={!canWrite}
						placeholder={canWrite ? t('agentInstructions.placeholder') : viewerReadOnlyMessage()}
						className="min-h-[240px] text-[12.5px] leading-[1.7]"
					/>
				</div>

				<div className="flex flex-wrap items-start gap-x-3 gap-y-1.5 border-t border-border bg-muted/30 px-6 py-3 text-xs text-muted-foreground">
					{/* Mockup 3089 — the shape of what you're about to save, beside the
					    warning about when it takes effect. */}
					<span className="shrink-0 font-mono text-[10px] font-semibold uppercase tracking-wider tabular-nums">
						{describeDraft(draft)}
					</span>
					<span className="flex min-w-[140px] flex-1 items-start gap-2">
						<AlertTriangle size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden />
						<span>{t('agentInstructions.runningWarning')}</span>
					</span>
				</div>

				<ResponsiveDialogFooter className="flex-row items-center gap-2 border-t border-border px-6 py-3 sm:justify-between">
					<Button
						variant="ghost"
						size="sm"
						className="text-xs font-medium text-muted-foreground hover:text-foreground"
						onClick={() => setDraft(saved)}
						disabled={!isDirty}
					>
						{t('agentInstructions.revert')}
					</Button>
					<div className="flex items-center gap-2">
						<Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
							{t('shared:action.cancel')}
						</Button>
						<ViewerTooltip>
							<Button
								size="sm"
								onClick={handleSave}
								disabled={!canWrite || !isDirty || updateActor.isPending}
							>
								{updateActor.isPending ? t('agentInstructions.saving') : t('shared:action.save')}
							</Button>
						</ViewerTooltip>
					</div>
				</ResponsiveDialogFooter>
			</ResponsiveDialogContent>
		</ResponsiveDialog>
	)
}
