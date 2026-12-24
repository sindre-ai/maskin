import { RequestCardSummary } from '@/components/chat/request-card-parts'
import {
	REQUEST_CARD,
	REQUEST_CARD_PRIMARY,
	REQUEST_CARD_TITLE,
} from '@/components/chat/request-card-styles'
import { DraftReadOnlyBox, DraftTextEditor } from '@/components/shared/draft-text-editor'
import { ObjectPreviewMeta } from '@/components/shared/object-preview-meta'
import {
	PostMoreButton,
	SocialPostCard,
	postNetworkOf,
	withoutMediaDetails,
} from '@/components/shared/social-post-card'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import type { ObjectResponse } from '@/lib/api'
import { cn } from '@/lib/cn'
import { NO_PICTURE_MESSAGE, lacksPicture, overLimitMessage } from '@/lib/post-limit'
import { uiLocale } from '@/lib/ui-language'
import type { ObjectPreview } from '@maskin/shared'
import { Link } from '@tanstack/react-router'
import { ArrowUpRight, Check, X } from 'lucide-react'
import { type Ref, useEffect, useRef } from 'react'

/** Below 768px every button on the card is at least 44px high. */
const TOUCH_TARGET = 'max-md:min-h-11'

// Text lines here are divs, not paragraphs: the chat message wraps its cards in a rule that sets
// every paragraph to the message's own size and colour, which would undo the small muted lines.

/** What an agent asked in the same message as the draft, shown above the preview. */
interface DraftCardNote {
	question: string
	reason?: string
}

interface DraftCardProps {
	workspaceId: string
	object: ObjectResponse
	preview: ObjectPreview
	agentName?: string
	workspaceName?: string
	updated: boolean
	note?: DraftCardNote
	/** The draft's text as the object holds it now. */
	shown: string
	/** What the person typed and has not sent yet. */
	edit: string | undefined
	textRef: Ref<HTMLDivElement>
	/** The text is cut at about 12 lines, and whether it is taller than that. */
	clamped: boolean
	overflowing: boolean
	editing: boolean
	/** The draft can be sent from this card: in a chat, or beside a loop view. */
	canAct: boolean
	/** Skip is a message to the agent, so it needs a chat. */
	canSkip: boolean
	skipped: boolean
	/** When the person declined, as the chat stored it. */
	skippedAt?: string | null
	/** Something is in flight, so the buttons wait (a send, a save or a skip). */
	busy: boolean
	/** The draft is being sent or saved to send. A skip is not a send, so it never sets this. */
	sending: boolean
	error: Error | null
	onEdit: () => void
	onDone: () => void
	onUndo: () => void
	onShowAll: () => void
	onShowLess: () => void
	onSend: () => void
	onSkip: () => void
}

/** The send button names the action for the channel; any kind that is none of these just says Send. */
export function sendLabel(kind: string): string {
	if (kind === 'email') return 'Send email'
	if (postNetworkOf(kind)) return 'Approve post'
	if (kind === 'linkedin_message' || kind === 'slack_message') return 'Send message'
	return 'Send'
}

function recipientOf(preview: ObjectPreview): string | null {
	const to = preview.recipients
		.filter((r) => r.role === 'to')
		.map((r) => r.name ?? r.address)
		.filter(Boolean)
	if (to.length > 0) return to.join(', ')
	return preview.details.find((d) => d.label === 'Channel')?.value ?? null
}

/**
 * The one sentence under the title that says why this card asks. Written by the product, never by
 * the agent, and keyed by action type so a type can get its own wording later. Every send says the
 * same for now.
 */
const APPROVAL_RULES: Record<string, string> = {
	linkedin_post: 'Approving posts it to your LinkedIn profile as shown.',
	instagram_post: 'Approving says this is final. You publish it yourself.',
	facebook_post: 'Approving says this is final. You publish it yourself.',
}
const DEFAULT_APPROVAL_RULE = 'Sending something to other people always asks you first.'

/** What the draft is called in a sentence: "this email", "this message", "this post". */
function nounOf(kind: string): 'email' | 'message' | 'post' | 'draft' {
	if (kind === 'email') return 'email'
	if (kind === 'linkedin_post' || kind === 'instagram_post' || kind === 'facebook_post')
		return 'post'
	if (kind === 'linkedin_message' || kind === 'slack_message') return 'message'
	return 'draft'
}

/** The question the card asks, naming what goes out and to whom. No recipient leaves the name out. */
export function approvalTitle(kind: string, who: string | null): string {
	if (kind === 'linkedin_post') return 'Approve this LinkedIn post?'
	if (kind === 'instagram_post') return 'Approve this Instagram post?'
	if (kind === 'facebook_post') return 'Approve this Facebook post?'
	const noun = nounOf(kind)
	return who ? `Send this ${noun} to ${who}?` : `Send this ${noun}?`
}

function clock(at: string | null | undefined): string | null {
	if (!at) return null
	const date = new Date(at)
	if (Number.isNaN(date.getTime())) return null
	return date.toLocaleTimeString(uiLocale(), { hour: '2-digit', minute: '2-digit' })
}

/**
 * A draft an agent asks to send, as one card: a title that says what goes out and to whom, the
 * rule sentence, the rows its channel shows, a two line preview of the text with Show full draft,
 * Edit in place, and one Send button named for the channel. Plain text for every channel, because
 * no provider sends formatting. Once the draft is sent, declined or fails, a folded line or an
 * error card takes this card's place and keyboard focus moves to it. All behaviour (approve, skip,
 * the cut) stays in `LinkedObjectCard`, which hands it in; this only draws it.
 */
export function DraftCard({
	workspaceId,
	object,
	preview,
	agentName,
	workspaceName,
	updated,
	note,
	shown,
	edit,
	textRef,
	clamped,
	overflowing,
	editing,
	canAct,
	canSkip,
	skipped,
	skippedAt,
	busy,
	sending: sendInFlight,
	error,
	onEdit,
	onDone,
	onUndo,
	onShowAll,
	onShowLess,
	onSend,
	onSkip,
}: DraftCardProps) {
	const delivery = preview.delivery?.state ?? 'draft'
	const isSlack = preview.kind === 'slack_message'
	// A social post is drawn as the network shows it, with its pictures (see `SocialPostCard`).
	const postNetwork = postNetworkOf(preview.kind)
	const edited = edit !== undefined
	const text = edit ?? shown
	const gated = clamped && overflowing
	const recipient = recipientOf(preview)
	// A missing recipient is its own state; any other missing field is told by the rows.
	const noRecipient = preview.missing.some((m) => /^(to|channel)$/i.test(m))
	const noPicture = lacksPicture(preview)
	const limit = preview.kind.startsWith('linkedin_') || postNetwork ? preview.maxLength : null
	const overLimit = limit !== null && text.length > limit
	const sent = delivery === 'sent'
	// Approved and not yet sent is the agent sending it now.
	const sending = !sent && (sendInFlight || (delivery === 'approved' && !edited))
	const sentAt = clock(preview.delivery?.at)
	const noun = nounOf(preview.kind)
	// The verb follows the action: a LinkedIn post is posted, everything else is sent.
	const isPost = preview.kind === 'linkedin_post'
	// Every post is approved, not sent: Instagram and Facebook are published by the person by hand.
	const isSocial = Boolean(postNetwork)
	const title = approvalTitle(preview.kind, recipient)
	const declined = skipped && !sent
	const failed = Boolean(error) && !sending && !sent && !declined
	const folded = sent || declined

	// When the open card gives way to a folded line or an error card, focus follows it so a
	// keyboard user is not left on a button that is gone. Not on first draw: a card that loads
	// already folded must not take focus from the page.
	const landingRef = useRef<HTMLDivElement>(null)
	const landing = folded ? 'folded' : failed ? 'failed' : 'open'
	const previousLanding = useRef(landing)
	useEffect(() => {
		if (previousLanding.current === 'open' && landing !== 'open') landingRef.current?.focus()
		previousLanding.current = landing
	}, [landing])

	if (folded) {
		const at = sent ? sentAt : clock(skippedAt)
		return (
			<div
				ref={landingRef}
				tabIndex={-1}
				data-draft-card-folded=""
				className="not-prose max-w-[660px] rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
			>
				<RequestCardSummary
					icon={sent ? Check : X}
					actions={
						sent ? (
							<Link
								to="/$workspaceId/objects/$objectId"
								params={{ workspaceId, objectId: object.id }}
								className="font-semibold text-muted-foreground underline underline-offset-2 hover:text-foreground max-md:inline-flex max-md:min-h-11 max-md:items-center"
							>
								{`View ${noun}`}
							</Link>
						) : undefined
					}
				>
					{sent
						? isPost
							? `Posted to LinkedIn${at ? ` at ${at}` : ''}`
							: isSocial
								? `Approved${at ? ` at ${at}` : ''}. You publish it yourself.`
								: `Sent${recipient ? ` to ${recipient}` : ''}${at ? ` at ${at}` : ''}`
						: `${isSocial ? 'Not approved' : 'Not sent'}. You declined${at ? ` at ${at}` : ''}.`}
				</RequestCardSummary>
			</div>
		)
	}

	if (failed && error) {
		return (
			<div
				ref={landingRef}
				tabIndex={-1}
				role="alert"
				data-draft-card-error=""
				className={cn(
					REQUEST_CARD,
					'not-prose max-w-[660px] outline-none focus-visible:ring-2 focus-visible:ring-ring',
				)}
			>
				<div className="min-w-0">
					<div className={REQUEST_CARD_TITLE}>
						{isPost
							? "Couldn't post to LinkedIn"
							: isSocial
								? `Couldn't approve the ${noun}`
								: `Couldn't send the ${noun}`}
					</div>
					<div className="mt-0.5 break-words text-[13px] text-muted-foreground">
						{`${error.message.replace(/[.\s]+$/, '')}. Nothing was ${isPost ? 'posted' : isSocial ? 'approved' : 'sent'}.`}
					</div>
				</div>
				<Button type="button" className={cn(REQUEST_CARD_PRIMARY, TOUCH_TARGET)} onClick={onSend}>
					Try again
				</Button>
			</div>
		)
	}

	// A post reads three lines before its "…more"; every other draft reads two before Show full draft.
	const textEditor = (
		<DraftTextEditor
			workspaceId={workspaceId}
			objectId={object.id}
			fallback={shown}
			bare
			focusOnOpen={Boolean(postNetwork)}
			canEdit={editing && canAct}
			readOnly={(value) => (
				<DraftReadOnlyBox
					text={edit ?? value}
					clamped={clamped}
					lines={postNetwork ? 3 : 2}
					fade={gated}
					textRef={textRef}
					bare
				/>
			)}
		/>
	)

	return (
		// biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own border and legend styling
		<div
			role="group"
			aria-label={title}
			data-draft-card=""
			data-linked-card=""
			className="@container not-prose mt-2 max-w-[660px] overflow-hidden rounded-xl border border-border bg-card"
		>
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
				<span className="min-w-0 flex-1">
					<span className="inline-block max-w-full truncate rounded-md bg-secondary px-2 py-1 align-middle font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-secondary-foreground">
						{preview.label}
					</span>
					{updated ? (
						<span
							data-linked-card-updated=""
							className="ml-1.5 inline-block rounded-md bg-brand-subtle px-2 py-1 align-middle font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-brand-subtle-foreground"
						>
							Updated
						</span>
					) : null}
					{edited ? (
						<span
							data-draft-card-edited=""
							className="ml-1.5 inline-block rounded-md bg-secondary px-2 py-1 align-middle font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-secondary-foreground"
						>
							Edited
						</span>
					) : null}
				</span>
				<Link
					to="/$workspaceId/objects/$objectId"
					params={{ workspaceId, objectId: object.id }}
					className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-1 text-xs text-muted-foreground hover:text-foreground"
				>
					<span className="sr-only @sm:not-sr-only">Open</span>
					<ArrowUpRight size={13} aria-hidden />
				</Link>
			</div>
			<div className="px-3">
				<div
					data-draft-card-title=""
					className="text-sm font-semibold leading-snug text-foreground"
				>
					{title}
				</div>
				<div data-draft-card-rule="" className="text-[12.5px] text-muted-foreground">
					{APPROVAL_RULES[preview.kind] ?? DEFAULT_APPROVAL_RULE}
				</div>
			</div>
			{note && delivery === 'draft' ? (
				<div data-draft-card-note="" className="px-3 pt-2">
					<div className="text-[12.5px] text-foreground">{note.question}</div>
					{note.reason ? (
						<div className="text-[12.5px] text-muted-foreground">{note.reason}</div>
					) : null}
				</div>
			) : null}

			<div
				data-draft-frame=""
				className={cn(
					'mx-3 mb-3 mt-2 rounded-lg border bg-background',
					// A post's ring is on its text alone (see `SocialPostCard`), so the rest of the card stays still.
					editing && canAct && !postNetwork ? 'border-ring ring-2 ring-ring' : 'border-border',
				)}
			>
				<div className="border-b border-border px-3 py-2 empty:hidden">
					<ObjectPreviewMeta
						preview={withoutMediaDetails(preview)}
						noRecipient={noRecipient}
						relabel={isSlack ? { Channel: 'To' } : undefined}
						extraRows={isSlack && agentName ? [{ label: 'As', value: agentName }] : undefined}
					/>
				</div>
				<div className={postNetwork ? 'p-2 text-[13.5px]' : 'px-3 py-2 text-[13.5px]'}>
					{postNetwork ? (
						<SocialPostCard
							preview={preview}
							workspaceId={workspaceId}
							editing={editing && canAct}
							more={
								gated || (overflowing && !clamped) ? (
									<PostMoreButton open={!gated} onClick={gated ? onShowAll : onShowLess} />
								) : null
							}
						>
							{/* Tap the text of a post to change it right where it stands: the card keeps its post
							    look and the box is the text itself (no separate editor). */}
							{canAct && !editing && !sending ? (
								// biome-ignore lint/a11y/useSemanticElements: the text is the control; a button would restyle it
								<div
									role="button"
									tabIndex={0}
									aria-label="Edit the post text"
									data-post-text-edit=""
									className="cursor-text rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
									onClick={() => {
										// Selecting words to copy is not a tap to edit.
										if (window.getSelection()?.toString()) return
										onEdit()
									}}
									onKeyDown={(event) => {
										if (event.key !== 'Enter' && event.key !== ' ') return
										event.preventDefault()
										onEdit()
									}}
								>
									{textEditor}
								</div>
							) : (
								textEditor
							)}
						</SocialPostCard>
					) : (
						textEditor
					)}
					{isSlack && (agentName || workspaceName) ? (
						<div data-draft-card-as="" className="pt-1.5 text-xs text-muted-foreground">
							{[agentName, workspaceName].filter(Boolean).join(' · ')}
						</div>
					) : null}
					{limit !== null ? (
						<div
							className={cn(
								'pt-1.5 text-right text-xs tabular-nums',
								overLimit ? 'text-destructive' : 'text-muted-foreground',
							)}
						>
							{text.length} / {limit}
						</div>
					) : null}
					{!postNetwork && (gated || (overflowing && !clamped)) ? (
						<Button
							type="button"
							variant="link"
							size="sm"
							className={cn('h-auto px-0 py-1 text-xs', TOUCH_TARGET)}
							aria-expanded={!gated}
							onClick={gated ? onShowAll : onShowLess}
						>
							{gated ? 'Show full draft' : 'Hide draft'}
						</Button>
					) : null}
				</div>
			</div>

			<div aria-live="polite" className="px-3 pb-3">
				{noRecipient && delivery === 'draft' ? (
					<div role="alert" className="pb-2 text-xs text-warning">
						No recipient. Ask the agent to add one before this can be sent.
					</div>
				) : null}
				{noPicture && delivery === 'draft' ? (
					<div role="alert" className="pb-2 text-xs text-warning">
						{NO_PICTURE_MESSAGE}
					</div>
				) : null}
				{overLimit && delivery === 'draft' ? (
					<div role="alert" className="pb-2 text-xs text-destructive">
						{overLimitMessage(text.length - (limit ?? 0))}
					</div>
				) : null}
				<div className="flex flex-wrap items-center justify-end gap-2">
					<CopyButton text={text} label ariaLabel="Copy the text" className={TOUCH_TARGET} />
					{canSkip ? (
						<Button
							type="button"
							variant="outline"
							size="sm"
							className={TOUCH_TARGET}
							onClick={onSkip}
							disabled={busy || sending}
						>
							{isSocial ? "Don't post" : "Don't send"}
						</Button>
					) : null}
					{edited && !editing ? (
						<Button
							type="button"
							variant="ghost"
							size="sm"
							className={TOUCH_TARGET}
							onClick={onUndo}
							disabled={sending}
						>
							Undo changes
						</Button>
					) : null}
					{canAct ? (
						editing ? (
							<Button
								type="button"
								variant="outline"
								size="sm"
								className={TOUCH_TARGET}
								onClick={onDone}
							>
								Done
							</Button>
						) : (
							<Button
								type="button"
								variant="outline"
								size="sm"
								className={TOUCH_TARGET}
								onClick={onEdit}
								disabled={sending}
							>
								Edit
							</Button>
						)
					) : null}
					<Button
						type="button"
						size="sm"
						className={cn('w-full @sm:w-auto', TOUCH_TARGET)}
						disabled={!canAct || busy || sending || preview.missing.length > 0 || overLimit}
						onClick={onSend}
					>
						{sending
							? isSocial
								? 'Approving...'
								: 'Sending...'
							: gated
								? isSocial
									? 'Read full post to approve'
									: 'Read full draft to send'
								: sendLabel(preview.kind)}
					</Button>
				</div>
			</div>
		</div>
	)
}
