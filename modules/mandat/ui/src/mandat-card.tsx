import { useId, useState } from 'react'
import { text } from './strings'
import type { HoldAnswer, MandatHold, MandatStrings, RungAnswer } from './types'

export interface MandatCardProps {
	hold: MandatHold
	/** The agent's name, for the heading. */
	agentName: string
	strings: MandatStrings
	/** False: the person may look but not answer (the host decides, and checks again on its server). */
	canEdit: boolean
	/** False hides the make-automatic button (for example a person who is not an admin). */
	canMakeAutomatic?: boolean
	/** The host saves the answer and says whether it worked. Until it does the buttons show pending. */
	onAnswer: (answer: HoldAnswer) => Promise<RungAnswer>
}

/** One held call: what the agent asked, and Approve, Reject or Approve and make it automatic. */
export function MandatCard({
	hold,
	agentName,
	strings,
	canEdit,
	canMakeAutomatic = true,
	onAnswer,
}: MandatCardProps) {
	const t = (key: string, vars?: Record<string, string>) => text(strings, key, vars)
	const headingId = useId()
	const [pending, setPending] = useState(false)
	const [failed, setFailed] = useState(false)
	const [done, setDone] = useState<HoldAnswer['answer'] | null>(null)

	const send = async (answer: HoldAnswer['answer'], makeAutomatic = false) => {
		setPending(true)
		setFailed(false)
		try {
			const result = await onAnswer({
				requestId: crypto.randomUUID(),
				hold: hold.id,
				answer,
				...(makeAutomatic ? { makeAutomatic: { to: 'tell' as const } } : {}),
			})
			if (result.ok) setDone(answer)
			else setFailed(true)
		} catch {
			setFailed(true)
		} finally {
			setPending(false)
		}
	}

	return (
		<article className="mandat-card" data-mandat="" aria-labelledby={headingId}>
			<h3 id={headingId} className="mandat-subtitle">
				{t('card.wants', { agent: agentName, tool: hold.tool })}
			</h3>
			<p className="mandat-card-text">{hold.text}</p>
			{done ? (
				<output className="mandat-notice">{t(`card.done.${done}`)}</output>
			) : (
				<div className="mandat-card-actions">
					<button
						type="button"
						className="mandat-button mandat-primary"
						disabled={!canEdit || pending}
						onClick={() => send('approve')}
					>
						{t('card.approve')}
					</button>
					<button
						type="button"
						className="mandat-button"
						disabled={!canEdit || pending}
						onClick={() => send('reject')}
					>
						{t('card.reject')}
					</button>
					{canMakeAutomatic ? (
						<button
							type="button"
							className="mandat-button"
							disabled={!canEdit || pending}
							onClick={() => send('approve', true)}
						>
							{t('card.auto', { agent: agentName })}
						</button>
					) : null}
				</div>
			)}
			{failed ? (
				<p className="mandat-error" role="alert">
					{t('error.save')}
				</p>
			) : null}
		</article>
	)
}
