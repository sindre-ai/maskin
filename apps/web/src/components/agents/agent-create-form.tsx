import { ViewerTooltip } from '@/components/shared/viewer-tooltip'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useCanWrite } from '@/hooks/use-can-write'
import { VIEWER_READ_ONLY_MESSAGE } from '@/lib/workspace-role'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

interface AgentCreateFormProps {
	onAutoCreate: (data: { name: string }) => void
	onUpdate?: (data: Record<string, unknown>) => void
	agent?: import('@/lib/api').ActorResponse
	isPending?: boolean
	error?: Error | null
}

export function AgentCreateForm({
	onAutoCreate,
	onUpdate,
	agent,
	isPending = false,
	error,
}: AgentCreateFormProps) {
	const { t } = useTranslation('agents')
	const canWrite = useCanWrite()
	const [name, setName] = useState('')
	const hasAutoCreatedRef = useRef(false)
	// Set by Esc so the blur it triggers puts the saved value back instead of saving the draft.
	const skipBlurSaveRef = useRef(false)
	const [descriptionDraft, setDescriptionDraft] = useState('')
	const [systemPromptDraft, setSystemPromptDraft] = useState('')
	const [llmProvider, setLlmProvider] = useState('anthropic')
	const [modelDraft, setModelDraft] = useState('')

	const isValid = name.trim().length > 0

	// Auto-create when form first becomes valid
	useEffect(() => {
		if (!isValid || hasAutoCreatedRef.current) return
		hasAutoCreatedRef.current = true
		onAutoCreate({ name: name.trim() })
	}, [isValid, name, onAutoCreate])

	const handleNameBlur = () => {
		if (skipBlurSaveRef.current) {
			skipBlurSaveRef.current = false
			return
		}
		if (agent && name.trim() !== agent.name && onUpdate) {
			onUpdate({ name: name.trim() })
		}
	}

	const handleDescriptionBlur = () => {
		if (skipBlurSaveRef.current) {
			skipBlurSaveRef.current = false
			return
		}
		const next = descriptionDraft.trim()
		if (agent && next !== (agent.description ?? '') && onUpdate) {
			onUpdate({ description: next })
		}
	}

	const handleEscape = (e: React.KeyboardEvent<HTMLElement>, revert: () => void) => {
		if (e.key !== 'Escape') return
		skipBlurSaveRef.current = true
		revert()
		e.currentTarget.blur()
	}

	const handleSystemPromptBlur = () => {
		if (agent && onUpdate) {
			onUpdate({ system_prompt: systemPromptDraft })
		}
	}

	const handleProviderChange = (provider: string) => {
		setLlmProvider(provider)
		if (agent && onUpdate) {
			onUpdate({ llm_provider: provider })
		}
	}

	const handleModelBlur = () => {
		if (agent && onUpdate) {
			onUpdate({ llm_config: { model: modelDraft || undefined } })
		}
	}

	return (
		<div className="w-full min-w-0 max-w-3xl mx-auto">
			{/* Name */}
			<ViewerTooltip className="flex w-full">
				<textarea
					value={name}
					onChange={(e) => {
						setName(e.target.value)
						e.target.style.height = 'auto'
						e.target.style.height = `${e.target.scrollHeight}px`
					}}
					onBlur={handleNameBlur}
					onKeyDown={(e) => {
						if (e.key === 'Enter') e.currentTarget.blur()
						handleEscape(e, () => setName(agent?.name ?? ''))
					}}
					placeholder={canWrite ? t('agentForm.namePlaceholder') : VIEWER_READ_ONLY_MESSAGE}
					disabled={!canWrite}
					// biome-ignore lint/a11y/noAutofocus: focus title on create
					autoFocus
					rows={1}
					className="w-full text-2xl font-bold tracking-tight bg-transparent border-none outline-none text-foreground mb-2 resize-none overflow-hidden p-0 focus:outline-none"
					ref={(el) => {
						if (el) {
							el.style.height = 'auto'
							el.style.height = `${el.scrollHeight}px`
						}
					}}
				/>
			</ViewerTooltip>

			{/* Description (short one-liner shown on the Agents page card) */}
			<ViewerTooltip className="flex w-full">
				<Input
					type="text"
					value={descriptionDraft}
					onChange={(e) => setDescriptionDraft(e.target.value)}
					onBlur={handleDescriptionBlur}
					onKeyDown={(e) => {
						if (e.key === 'Enter') e.currentTarget.blur()
						handleEscape(e, () => setDescriptionDraft(agent?.description ?? ''))
					}}
					placeholder={canWrite ? t('agentForm.descriptionPlaceholder') : VIEWER_READ_ONLY_MESSAGE}
					disabled={!canWrite}
					maxLength={80}
					className="mb-3 border-none bg-transparent px-0 text-sm text-muted-foreground shadow-none focus-visible:ring-0"
				/>
			</ViewerTooltip>

			{/* Metadata badges row */}
			<div className="flex flex-wrap items-center gap-2 mb-6">
				<span className="inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium text-type-agent-text bg-type-agent-bg">
					{t('agentForm.badgeAgent')}
				</span>
				<span className="flex items-center gap-1.5 text-xs">
					<span className="h-1.5 w-1.5 rounded-full bg-text-muted" />
					<span className="text-muted-foreground">{t('agentForm.statusIdle')}</span>
				</span>
			</div>

			{/* Instructions */}
			<Section title={t('agentForm.instructions')}>
				<ViewerTooltip className="flex w-full">
					<Textarea
						value={systemPromptDraft}
						onChange={(e) => setSystemPromptDraft(e.target.value)}
						onBlur={handleSystemPromptBlur}
						placeholder={
							canWrite ? t('agentForm.instructionsPlaceholder') : VIEWER_READ_ONLY_MESSAGE
						}
						disabled={!canWrite}
						className="min-h-[120px] font-mono text-sm"
					/>
				</ViewerTooltip>
			</Section>

			{/* LLM Configuration */}
			<Section title={t('agentForm.llmConfig')}>
				<div className="flex flex-col sm:flex-row gap-3">
					<div className="flex-1">
						<Label>{t('agentForm.provider')}</Label>
						<ViewerTooltip className="flex w-full">
							<Select value={llmProvider} onValueChange={handleProviderChange} disabled={!canWrite}>
								<SelectTrigger>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="anthropic">Anthropic</SelectItem>
									<SelectItem value="openai">OpenAI</SelectItem>
								</SelectContent>
							</Select>
						</ViewerTooltip>
					</div>
					<div className="flex-1">
						<Label>{t('agentForm.model')}</Label>
						<ViewerTooltip className="flex w-full">
							<Input
								type="text"
								value={modelDraft}
								onChange={(e) => setModelDraft(e.target.value)}
								onBlur={handleModelBlur}
								placeholder={canWrite ? t('agentForm.modelPlaceholder') : VIEWER_READ_ONLY_MESSAGE}
								disabled={!canWrite}
							/>
						</ViewerTooltip>
					</div>
				</div>
			</Section>

			{isPending && <p className="text-xs text-muted-foreground">{t('agentForm.creating')}</p>}

			{error && (
				<div className="rounded bg-error/10 px-3 py-2 text-sm text-error">
					{error.message || t('agentForm.createFailed')}
				</div>
			)}
		</div>
	)
}

function Section({
	title,
	children,
}: {
	title: string
	children: React.ReactNode
}) {
	return (
		<div className="mb-6">
			<h3 className="text-xs font-medium uppercase tracking-wider text-muted-foreground mb-2">
				{title}
			</h3>
			{children}
		</div>
	)
}
