import { Button } from '@/components/ui/button'
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useActors, useDefaultChatAgent } from '@/hooks/use-actors'
import { PILL_BUTTON } from '@/lib/pill-button'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

const LAST_AGENT_KEY = 'desktop-teach-agent'

function readLastAgent(): string | null {
	try {
		return localStorage.getItem(LAST_AGENT_KEY)
	} catch {
		return null
	}
}

function rememberAgent(id: string): void {
	try {
		localStorage.setItem(LAST_AGENT_KEY, id)
	} catch {
		// Storage can be blocked (private window); the choice just isn't remembered.
	}
}

export type TeachStartInput = { agentId: string; agentName: string; description: string }

/**
 * Asks which agent should learn the task and what is about to be shown, then
 * hands off to the recorder. The agent is the one that writes the skill and gets
 * it attached, so the person decides whose skill set grows.
 */
export function TeachDialog({
	open,
	onOpenChange,
	workspaceId,
	onStart,
}: {
	open: boolean
	onOpenChange: (open: boolean) => void
	workspaceId: string
	onStart: (input: TeachStartInput) => void
}) {
	const { t } = useTranslation('leftovers')
	const { data: actors } = useActors(workspaceId, { enabled: open })
	const defaultAgent = useDefaultChatAgent()
	const agents = useMemo(
		() =>
			(actors ?? []).filter((a) => a.type === 'agent').sort((a, b) => a.name.localeCompare(b.name)),
		[actors],
	)
	const [picked, setPicked] = useState<string | null>(null)
	const [description, setDescription] = useState('')

	// The person's explicit pick wins; otherwise the last agent they taught, then
	// the workspace's default agent, then the first one.
	const agentId = useMemo(() => {
		if (picked && agents.some((a) => a.id === picked)) return picked
		const last = readLastAgent()
		if (last && agents.some((a) => a.id === last)) return last
		if (defaultAgent && agents.some((a) => a.id === defaultAgent.id)) return defaultAgent.id
		return agents[0]?.id ?? ''
	}, [picked, agents, defaultAgent])

	const agent = agents.find((a) => a.id === agentId)
	const trimmed = description.trim()
	const canStart = !!agent && trimmed.length >= 3

	function handleStart(e: React.FormEvent) {
		e.preventDefault()
		if (!agent || !canStart) return
		rememberAgent(agent.id)
		onStart({ agentId: agent.id, agentName: agent.name, description: trimmed })
		setDescription('')
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-lg">
				<form onSubmit={handleStart} className="flex flex-col gap-4">
					<DialogHeader>
						<DialogTitle>{t('home.desktop.teach.title')}</DialogTitle>
						<DialogDescription>{t('home.desktop.teach.description')}</DialogDescription>
					</DialogHeader>

					<div className="flex flex-col gap-1.5">
						<Label htmlFor="teach-agent">{t('home.desktop.teach.agentLabel')}</Label>
						<Select value={agentId} onValueChange={setPicked} disabled={agents.length === 0}>
							<SelectTrigger id="teach-agent">
								<SelectValue
									placeholder={
										agents.length === 0
											? t('home.desktop.teach.noAgents')
											: t('home.desktop.teach.pickAgent')
									}
								/>
							</SelectTrigger>
							<SelectContent>
								{agents.map((a) => (
									<SelectItem key={a.id} value={a.id}>
										{a.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					<div className="flex flex-col gap-1.5">
						<Label htmlFor="teach-description">{t('home.desktop.teach.whatLabel')}</Label>
						<Textarea
							id="teach-description"
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							placeholder={t('home.desktop.teach.placeholder')}
							rows={3}
							maxLength={2000}
						/>
					</div>

					<p className="text-[13px] text-muted-foreground">{t('home.desktop.teach.warning')}</p>

					<DialogFooter>
						<Button
							type="button"
							variant="outline"
							className={PILL_BUTTON}
							onClick={() => onOpenChange(false)}
						>
							{t('home.desktop.teach.cancel')}
						</Button>
						<Button type="submit" className={PILL_BUTTON} disabled={!canStart}>
							{t('home.desktop.teach.start')}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	)
}
