import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useActors, useUpdateActor } from '@/hooks/use-actors'
import { useCanWrite } from '@/hooks/use-can-write'
import { trackAgentTeamTagAdded } from '@/lib/analytics'
import type { ActorResponse } from '@/lib/api'
import { queryKeys } from '@/lib/query-keys'
import { useWorkspace } from '@/lib/workspace-context'
import { TAG_MAX_COUNT, TAG_MAX_LENGTH, compareTags } from '@maskin/shared'
import { useQueryClient } from '@tanstack/react-query'
import { Plus, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

type TagError = 'saveFailed' | 'duplicate' | 'tooMany'

/**
 * The tags of one agent, in its page header: removable chips, a "+ Add tag" control that opens an
 * inline field, and a line saying the first tag, A to Z, is the team. Enter adds and saves;
 * the x on a chip removes and saves. A failed save puts the chips back and says so. A viewer sees
 * the chips with no add or remove.
 *
 * The rules are the server's: up to 10 tags of up to 40 characters, case kept.
 */
export function AgentTags({ agent }: { agent: Pick<ActorResponse, 'id' | 'name' | 'tags'> }) {
	const { t } = useTranslation('agents')
	const { workspaceId } = useWorkspace()
	const canWrite = useCanWrite()
	const queryClient = useQueryClient()
	const updateActor = useUpdateActor(workspaceId)
	const { data: actors } = useActors(workspaceId)

	const saved = useMemo(() => agent.tags ?? [], [agent.tags])
	// The list shown while a save is in flight or just landed; undefined means show what is stored.
	const [pending, setPending] = useState<string[] | undefined>()
	const [saving, setSaving] = useState(false)
	const [adding, setAdding] = useState(false)
	const [draft, setDraft] = useState('')
	const [active, setActive] = useState(-1)
	const [error, setError] = useState<TagError | null>(null)
	const [note, setNote] = useState<string | null>(null)
	const settledRef = useRef(false)
	const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

	useEffect(() => () => clearTimeout(noteTimer.current), [])

	const tags = pending ?? saved

	// Every tag in use on an agent in the workspace, offered while typing. One spelling per tag.
	const suggestions = useMemo(() => {
		const seen = new Map<string, string>()
		for (const actor of actors ?? []) {
			for (const tag of actor.tags ?? [])
				if (!seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag)
		}
		return [...seen.values()].sort(compareTags)
	}, [actors])

	if (tags.length === 0 && !canWrite) return null

	const query = draft.trim().toLowerCase()
	const matches = adding
		? suggestions
				.filter(
					(tag) =>
						!tags.some((x) => x.toLowerCase() === tag.toLowerCase()) &&
						tag.toLowerCase().includes(query),
				)
				.slice(0, 8)
		: []

	function flash(text: string) {
		setNote(text)
		clearTimeout(noteTimer.current)
		noteTimer.current = setTimeout(() => setNote(null), 2000)
	}

	function save(next: string[], message: string, added: boolean) {
		setError(null)
		setNote(null)
		setPending(next)
		setSaving(true)
		updateActor.mutate(
			{ id: agent.id, data: { tags: next } },
			{
				onSuccess: (result) => {
					queryClient.setQueryData<ActorResponse>(queryKeys.actors.detail(agent.id), (old) =>
						old ? { ...old, tags: result.tags ?? next } : old,
					)
					setPending(undefined)
					setSaving(false)
					flash(message)
					if (added) trackAgentTeamTagAdded({ tag_count_after: next.length, source: 'agent_page' })
				},
				onError: () => {
					// Dropping the override puts the stored chips back.
					setPending(undefined)
					setSaving(false)
					setError('saveFailed')
				},
			},
		)
	}

	function cancel() {
		if (settledRef.current) return
		settledRef.current = true
		setDraft('')
		setError(null)
		setAdding(false)
	}

	function commit(chosen?: string) {
		if (settledRef.current) return
		const value = (chosen ?? draft).trim().slice(0, TAG_MAX_LENGTH)
		if (!value) {
			cancel()
			return
		}
		if (tags.some((tag) => tag.toLowerCase() === value.toLowerCase())) {
			// Keep the field open so the person can type another name.
			setError('duplicate')
			return
		}
		if (tags.length >= TAG_MAX_COUNT) {
			setError('tooMany')
			return
		}
		settledRef.current = true
		setDraft('')
		setAdding(false)
		save([...tags, value], t('agentTags.added', { tag: value }), true)
	}

	function remove(tag: string) {
		save(
			tags.filter((existing) => existing !== tag),
			t('agentTags.removed', { tag }),
			false,
		)
	}

	return (
		<div className="flex flex-col gap-1.5 text-[13px]">
			<section aria-label={t('agentTags.title')} className="flex flex-wrap items-center gap-2">
				<span className="shrink-0 text-muted-foreground">{t('agentTags.title')}</span>
				{tags.map((tag) => (
					<Badge
						key={tag}
						variant="secondary"
						className={`h-7 gap-1.5 px-3 text-[12.5px] font-medium ${saving ? 'opacity-60' : ''}`}
					>
						{tag}
						{canWrite && (
							<button
								type="button"
								aria-label={t('agentTags.removeTag', { tag })}
								disabled={saving}
								onClick={() => remove(tag)}
								className="-mr-1 grid size-4 place-items-center rounded-full text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
							>
								<X size={12} aria-hidden="true" />
							</button>
						)}
					</Badge>
				))}
				{canWrite &&
					(adding ? (
						<div className="relative">
							<Input
								autoFocus
								value={draft}
								maxLength={TAG_MAX_LENGTH}
								aria-invalid={error !== null && error !== 'saveFailed'}
								onChange={(e) => {
									setDraft(e.target.value)
									setActive(-1)
									setError(null)
								}}
								onBlur={() => commit()}
								onKeyDown={(e) => {
									if (e.key === 'ArrowDown' && matches.length > 0) {
										e.preventDefault()
										setActive((i) => (i + 1) % matches.length)
									}
									if (e.key === 'ArrowUp' && matches.length > 0) {
										e.preventDefault()
										setActive((i) => (i <= 0 ? matches.length - 1 : i - 1))
									}
									if (e.key === 'Enter') {
										e.preventDefault()
										commit(matches[active])
									}
									if (e.key === 'Escape') cancel()
								}}
								placeholder={t('agentTags.placeholder')}
								aria-label={t('agentTags.newTag')}
								className="h-7 w-44 rounded-full text-[12.5px]"
							/>
							{matches.length > 0 && (
								<div
									aria-label={t('agentTags.existing')}
									className="absolute left-0 top-full z-30 mt-1 max-h-56 min-w-full overflow-auto rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-md"
								>
									{matches.map((match, i) => (
										<button
											key={match}
											type="button"
											aria-current={i === active ? 'true' : undefined}
											tabIndex={-1}
											// mousedown, not click: the field would blur and commit the half-typed text first.
											onMouseDown={(e) => {
												e.preventDefault()
												commit(match)
											}}
											className={`block w-full whitespace-nowrap rounded-lg px-3 py-1.5 text-left text-[13px] ${i === active ? 'bg-accent text-accent-foreground' : 'hover:bg-muted'}`}
										>
											{match}
										</button>
									))}
								</div>
							)}
						</div>
					) : (
						<Button
							type="button"
							variant="outline"
							size="sm"
							disabled={saving}
							onClick={() => {
								settledRef.current = false
								setAdding(true)
							}}
							className="h-7 rounded-full border-dashed text-[12.5px] text-muted-foreground"
						>
							<Plus size={12} aria-hidden="true" />
							{t('agentTags.addTag')}
						</Button>
					))}
			</section>
			{canWrite && <p className="text-[12px] text-muted-foreground">{t('agentTags.hint')}</p>}
			{error && (
				<p role="alert" className="text-[12px] text-destructive">
					{t(`agentTags.error.${error}`, { count: TAG_MAX_COUNT })}
				</p>
			)}
			<p aria-live="polite" className="min-h-0 text-[12px] text-muted-foreground">
				{note}
			</p>
		</div>
	)
}
