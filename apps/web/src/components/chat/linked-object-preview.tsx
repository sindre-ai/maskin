import { answeredTime } from '@/components/chat/answered-question-row'
import { DraftCard } from '@/components/chat/draft-card'
import { typeIconOf, typeTileClass } from '@/components/chat/linked-card-face'
import {
	AgentReferenceCard,
	AgentReferenceChip,
	ChatReferenceCard,
	ChatReferenceChip,
	GithubCardOrLink,
	GithubReferenceChip,
	LoopReferenceCard,
	LoopReferenceChip,
	ObjectReferenceCard,
	ObjectReferenceChip,
	OtherWorkspaceCard,
	OtherWorkspaceChip,
	SettingsReferenceChip,
	TriggerReferenceCard,
	TriggerReferenceChip,
	useDriver,
} from '@/components/chat/linked-object-reference'
import { useLinkedPanel } from '@/components/chat/linked-panel-context'
import { StatusSelect } from '@/components/objects/property-selects'
import { ActorAvatar } from '@/components/shared/actor-avatar'
import { CardBodyClamp, CardPropertiesLine } from '@/components/shared/chat-card-look'
import { DraftReadOnlyBox, DraftTextEditor } from '@/components/shared/draft-text-editor'
import { FilePreview, isPreviewableFile } from '@/components/shared/file-preview'
import { type LinkedCardsOptions, MarkdownContent } from '@/components/shared/markdown-content'
import { ObjectPreviewMeta } from '@/components/shared/object-preview-meta'
import { StatusRingWord } from '@/components/shared/status-badge'
import { WorkingMark } from '@/components/shared/working-mark'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { useActors } from '@/hooks/use-actors'
import {
	flattenMessagesOldestFirst,
	useConversationMessages,
	useSendMessage,
} from '@/hooks/use-conversation'
import { useApproveDraft, useDraftEdit } from '@/hooks/use-draft-editor'
import { useFiles } from '@/hooks/use-files'
import { useObjectTypeLabel } from '@/hooks/use-object-type-label'
import { useObject, useUpdateObject } from '@/hooks/use-objects'
import type { QuestionDraftNote } from '@/hooks/use-question-draft-notes'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { statusLabel } from '@/lib/constants'
import { clearDraftEdit } from '@/lib/draft-edits'
import {
	type GithubCardLink,
	type GithubTarget,
	type LinkedTarget,
	type SettingsTarget,
	isOtherWorkspace,
	showsObjectCard,
	showsTextCard,
} from '@/lib/linked-objects'
import { describeObjectProperties } from '@/lib/object-properties'
import { useWorkspace } from '@/lib/workspace-context'
import { Link } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import { ArrowRight, ArrowUpRight, Check, ChevronDown, PanelRight } from 'lucide-react'
import {
	type ReactNode,
	createContext,
	useContext,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import { useTranslation } from 'react-i18next'

/** A tap this soon after "Read full draft to approve" opened the text is the same double tap, not a yes. */
const REVEAL_SETTLE_MS = 500

/**
 * The person's message when they skip a draft. The card finds it again after a reload by this
 * text and the draft's id in the message's `context_objects`, so no draft state or API is needed.
 */
export const SKIP_DRAFT_TEXT = 'Skip: do not send this draft'

/** What an agent asked in the same message as a draft sits in that draft's card, by draft id, provided around a message that links a draft and also asks a question. */
export const DraftNotesContext = createContext<ReadonlyMap<string, QuestionDraftNote>>(new Map())

/** Drafts a message shows in one batch card: their own card is not drawn, the link stays a link. */
export const BatchedDraftIdsContext = createContext<ReadonlySet<string>>(new Set())

interface PreviewProps {
	workspaceId: string
	objectId: string
	/** Open straight away instead of contracted (the drawer's working view). */
	defaultExpanded?: boolean
	className?: string
	/** The chat the message is in and the agent that wrote it; together they let an approval
	 *  or a status change tell that agent. Without them the card only previews. */
	conversationId?: string
	agentId?: string
	/** A draft edited since an earlier message showed it: the header says Updated. */
	updated?: boolean
	/** The card sits beside a loop view, in no chat: status changes and Approve work as the
	 *  person, no agent is told, a status change is refused if the object has moved on since the
	 *  card showed it, and an object with no text still draws its header, title and status. */
	standalone?: boolean
	/** Called when the person presses a button that changes something, before it is sent. */
	onAction?: (action: 'status_change' | 'approve') => void
}

/** One object drawn as a card: what it says, its status, Approve for a draft. Draws any object that has text; callers decide which objects deserve a card (see `hasPreviewCard`). */
export function LinkedObjectCard({
	workspaceId,
	objectId,
	conversationId,
	agentId,
	updated = false,
	defaultExpanded = false,
	className,
	standalone = false,
	onAction,
}: PreviewProps) {
	const { t } = useTranslation('chats')
	const { data: object } = useObject(objectId)
	// One header row; a card starts folded unless it is a draft to approve, and the driver and
	// working state show on the row.
	const driver = useDriver(workspaceId, object)
	const [editing, setEditing] = useState(false)
	// The draft card names the agent that sends it, which needs the workspace's actors.
	const { data: actors } = useActors(workspaceId)
	const { workspace } = useWorkspace()
	const typeLabel = useObjectTypeLabel()
	const TypeIcon = typeIconOf(object?.type ?? '')
	const update = useUpdateObject(workspaceId)
	const approve = useApproveDraft()
	// What the person has typed into the draft and not approved yet; approving saves it first.
	const edit = useDraftEdit(objectId)
	const linkedPanel = useLinkedPanel()
	// A draft is always a full card (its text and Approve are what the person came for), so it
	// starts open. Any other object starts contracted, showing the header and title; the text and
	// the next-phase button appear once the top of the card is clicked. `toggled` is the person's
	// own choice and wins once made.
	const [toggled, setToggled] = useState<boolean | null>(null)
	const expanded = toggled ?? (defaultExpanded || Boolean(object?.preview))
	// A long draft shows about 12 lines until the person asks for all of it. `revealedHash` is the
	// text they opened in full, so a draft that changes underneath them is clamped again.
	const [revealedHash, setRevealedHash] = useState<string | null>(null)
	const textRef = useRef<HTMLDivElement>(null)
	const revealedAt = useRef(0)
	// What the person has seen in full: the draft's hash, or for a task with no preview its text.
	const draftHash = object?.preview?.content_hash ?? object?.content ?? undefined
	const clamped = Boolean(draftHash) && draftHash !== revealedHash
	// Whether the text is taller than the clamp, and for which text. Measured, not counted,
	// because a wrapped paragraph is as many lines as it looks. Only the read only text is ever
	// measured: the text box is taller than the same words read, so measuring it would flip the
	// answer that decides whether it is drawn, every frame. The box therefore opens only once
	// the text has been measured, and keeps that answer while it is open.
	const [verdict, setVerdict] = useState<{ hash: string | undefined; overflowing: boolean } | null>(
		null,
	)
	const measured = verdict !== null && verdict.hash === draftHash
	const overflowing = measured && verdict.overflowing
	// A chat card and a standalone card (beside a loop view) both let the person edit the text:
	// the person types it on this card, outside any view, and it saves as them. Skip needs a chat.
	const inChat = Boolean(conversationId && agentId)
	const canEditBody = inChat || standalone
	const canEditText =
		canEditBody &&
		object?.preview?.delivery?.state !== 'sent' &&
		measured &&
		!(clamped && overflowing)
	// A draft in chat is drawn as the one draft card (see `DraftCard`).
	const drawsDraftCard = Boolean(object?.preview) && (inChat || standalone)
	// The draft card edits only when the person presses Edit; the approval card elsewhere always shows the text box.
	const editorOpen = drawsDraftCard ? editing : Boolean(object?.preview) && canEditText
	const note = useContext(DraftNotesContext).get(objectId)
	// Skip is a message to the agent in this chat. Whether it was sent is read back from the chat's
	// messages, so the card says Skipped again after a reload.
	const sendMessage = useSendMessage(conversationId ?? '', workspaceId)
	const { data: chatMessages } = useConversationMessages(conversationId ?? '', workspaceId, {
		enabled: inChat && Boolean(object?.preview),
	})
	const skippedMessage = useMemo(() => {
		const me = getStoredActor()?.id
		return flattenMessagesOldestFirst(chatMessages).find(
			(m) =>
				m.actorId === me &&
				m.content === SKIP_DRAFT_TEXT &&
				m.metadata?.context_objects?.some((o) => o.id === objectId),
		)
	}, [chatMessages, objectId])
	const skipped = skippedMessage !== undefined
	// Once a draft is approved, sent or declined it keeps a status line and shows 3 lines of its
	// text, with Show full draft for the rest. A draft that waits for Approve stays open, and an
	// approved draft that was edited again waits for its new approval.
	const settled =
		Boolean(object?.preview) &&
		(object?.preview?.delivery?.state === 'sent' ||
			(object?.preview?.delivery?.state === 'approved' && edit === undefined) ||
			skipped)
	const [showFullDraft, setShowFullDraft] = useState(false)
	const settledRef = useRef<HTMLDivElement>(null)
	const [settledCut, setSettledCut] = useState(false)
	const cutAtThree = settled && !showFullDraft
	// biome-ignore lint/correctness/useExhaustiveDependencies: measure again when the text changes
	useLayoutEffect(() => {
		const el = settledRef.current
		if (!el || !cutAtThree) return
		setSettledCut(el.scrollHeight > el.clientHeight + 1)
	}, [cutAtThree, object?.content, object?.preview?.body])

	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measure when the text or the open state changes
	useLayoutEffect(() => {
		const el = textRef.current
		if (!el || !clamped || editorOpen) return
		const measure = () =>
			setVerdict({ hash: draftHash, overflowing: el.scrollHeight > el.clientHeight + 1 })
		measure()
		if (typeof ResizeObserver === 'undefined') return
		const observer = new ResizeObserver(measure)
		observer.observe(el)
		return () => observer.disconnect()
	}, [clamped, editorOpen, expanded, object?.content, draftHash])

	// Nothing for an object that is missing, in another workspace, or has no
	// text: the link in the message is still there, so the preview only ever adds.
	const body = object?.content?.trim()
	if (!object || object.workspaceId !== workspaceId || (!body && !standalone)) return null

	// The workspace's own statuses for this object's type, never a fixed list.
	const statuses =
		(workspace.settings as { statuses?: Record<string, string[]> } | undefined)?.statuses?.[
			object.type
		] ?? []
	const canAct = inChat || standalone
	const working = object.active_session_state === 'running'
	// Sent with an approval or a status change so the server tells the agent behind the card.
	// Nothing is posted in the chat: the person did not write a message.
	const chat =
		conversationId && agentId ? { conversation_id: conversationId, agent_id: agentId } : undefined
	// A draft an integration can deliver (an email, a LinkedIn message or post, a Slack message)
	// has a preview. Its card says what it is, shows where it goes and ends in an approval
	// instead of the next phase: the person's yes to this exact text, after which the agent is
	// told to send it. Which objects qualify, and how they are sent, is the integration's own
	// declaration (`deliverables`), so this card knows nothing of LinkedIn.
	const preview = object.preview ?? null
	// A draft keeps its own card; every other object draws its opened text in the page look.
	const cardLook = !preview
	// Open, an object that is not a draft draws the page look header; folded, and a draft, keep the one row.
	const pageLook = cardLook && expanded
	// Open, the preview block shows who it goes to and what kind of message it is; the line under
	// the title then leaves those out. Contracted, that block is hidden and the line keeps them.
	const properties = describeObjectProperties(
		object.metadata,
		expanded && preview
			? {
					recipients: preview.recipients.flatMap((r) => [r.name, r.address]),
					label: preview.label,
				}
			: undefined,
	)
	const delivery = preview?.delivery?.state
	// What would go out. For most drafts that is the whole text; for one that carries a header
	// (a LinkedIn post filed with its account and angle) it is the post alone, and that is
	// what the card shows. Such a text is edited on the object page, where the header is.
	const shown = preview ? preview.body : (body ?? '')
	// A draft is edited in the shared draft editor (the For You card uses it too); any other
	// object with text keeps click-to-edit, saved when you click away.
	const copied = edit ?? shown
	// Edited text waiting to be approved can be approved again, even after an earlier approval.
	const approved = delivery === 'approved' && edit === undefined
	// A draft that does not fit the clamp cannot be approved until its full text has been opened.
	// Its button stays enabled and reads "Read full draft to approve": the first tap opens the
	// text and sends nothing. Checked in the handler too, so no path approves clamped text.
	const gated = clamped && overflowing
	// The phase after this one in the workspace's own order, if there is one.
	const nextStatus = statuses[statuses.indexOf(object.status) + 1]

	// The agent is always told, by the server, with the text as it stands so it can compare it
	// with what the task holds now before it sends anything.
	const moveTo = (status: string) => {
		if (status === object.status) return
		onAction?.('status_change')
		update.mutate({
			id: object.id,
			data: { status, chat, ...(standalone ? { expected_status: object.status } : {}) },
		})
	}

	// The person's yes to this exact text. The server tells the agent to send it, with the text,
	// so it does not have to guess what was approved. On a clamped draft the first tap only opens
	// the full text, and a tap right after it is ignored: on a draft just over the clamp the button
	// moves down less than its own height, so the second tap of a double tap lands on it again.
	const approveDraft = () => {
		if (!preview) return
		if (gated) {
			revealedAt.current = Date.now()
			setRevealedHash(draftHash ?? null)
			return
		}
		if (Date.now() - revealedAt.current < REVEAL_SETTLE_MS) return
		onAction?.('approve')
		approve.mutate({ draft: { object_id: object.id, body: preview.body, preview }, chat })
	}

	// A hidden nudge, like a card's Done: the agent hears it, the chat does not draw it.
	const skipDraft = () => {
		if (skipped || sendMessage.isPending) return
		sendMessage.mutate({
			content: SKIP_DRAFT_TEXT,
			metadata: {
				hidden_from_chat: true,
				context_objects: [{ id: object.id, type: object.type, title: object.title?.slice(0, 500) }],
			},
		})
	}

	if (drawsDraftCard && preview) {
		return (
			<DraftCard
				workspaceId={workspaceId}
				object={object}
				preview={preview}
				agentName={actors?.find((a) => a.id === agentId)?.name}
				workspaceName={workspace.name}
				updated={updated}
				note={note}
				shown={shown}
				edit={edit}
				textRef={textRef}
				clamped={clamped}
				overflowing={overflowing}
				editing={editing}
				canAct={canAct && delivery !== 'sent'}
				canSkip={inChat}
				skipped={skipped}
				skippedAt={skippedMessage?.createdAt}
				busy={approve.isPending || update.isPending || sendMessage.isPending}
				sending={approve.isPending || update.isPending}
				error={approve.error}
				onEdit={() => {
					// Editing needs the whole text, so a cut draft is opened first.
					setRevealedHash(draftHash ?? null)
					setEditing(true)
				}}
				onDone={() => setEditing(false)}
				onUndo={() => clearDraftEdit(object.id)}
				onShowAll={() => {
					revealedAt.current = 0
					setRevealedHash(draftHash ?? null)
				}}
				onShowLess={() => setRevealedHash(null)}
				onSend={approveDraft}
				onSkip={skipDraft}
			/>
		)
	}

	return (
		<div
			data-linked-card=""
			className={cn(
				'@container not-prose mt-2 max-w-[660px] overflow-hidden rounded-xl border border-border bg-card',
				className,
			)}
		>
			{/* The whole top (header and title) toggles the card. The status menu and
			    Open stop the click so they keep doing their own job; the status menu's
			    dropdown is portalled but still bubbles through React, so it is covered too. */}
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: the chevron button inside is the keyboard path; its click bubbles here */}
			<div className="cursor-pointer" onClick={() => setToggled(!expanded)}>
				<div
					className={cn(
						'flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2',
						// The page look of an object has no divider under the header: header and body share the card fill.
						expanded && !cardLook && 'border-b border-border',
					)}
				>
					{pageLook ? (
						// Open, the page look: the type chip and Updated here, the driver line and the title under the row.
						<span className="min-w-0 flex-1">
							<span className="inline-block max-w-full truncate rounded-md bg-secondary px-2 py-1 align-middle font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-secondary-foreground">
								{typeLabel(object.type)}
							</span>
							{updated ? (
								<span
									data-linked-card-updated=""
									className="ml-1.5 inline-block rounded-md bg-brand-subtle px-2 py-1 align-middle font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-brand-subtle-foreground"
								>
									{t('linkedObjectPreview.updated')}
								</span>
							) : null}
						</span>
					) : (
						<span className="flex min-w-0 flex-1 items-center gap-2">
							<span
								aria-hidden="true"
								className={cn(
									'grid size-6 shrink-0 place-items-center rounded-md',
									typeTileClass(object.type),
								)}
							>
								<TypeIcon size={14} aria-hidden />
							</span>
							<span className="sr-only">{preview?.label ?? typeLabel(object.type)}:</span>
							<span
								className={cn(
									'min-w-0 text-sm font-semibold leading-snug text-foreground',
									expanded ? 'break-words' : 'line-clamp-2 @sm:line-clamp-1',
								)}
							>
								{object.title || t('linkedObjectPreview.untitled')}
							</span>
							{updated ? (
								<span
									data-linked-card-updated=""
									className="shrink-0 rounded-md bg-brand-subtle px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-brand-subtle-foreground"
								>
									{t('linkedObjectPreview.updated')}
								</span>
							) : null}
						</span>
					)}
					{!expanded ? (
						<FoldedDriver driver={driver} working={object.active_session_state === 'running'} />
					) : null}
					{canAct && statuses.length > 0 ? (
						expanded ? (
							// On a narrow card the status menu takes a row of its own instead of being cut off.
							<span
								className={cn(
									'order-last w-full @sm:order-none @sm:w-auto',
									// A 28px chip, 44px on touch.
									'[&_button]:h-7! [&_button]:pointer-coarse:h-11!',
								)}
								onClick={(e) => e.stopPropagation()}
								onKeyDown={(e) => e.stopPropagation()}
							>
								<StatusSelect
									current={object.status}
									options={statuses}
									onChange={moveTo}
									variant="chip"
								/>
							</span>
						) : (
							// Contracted, the status is a plain chip: the control lives in the full card.
							<StatusRingWord status={object.status} />
						)
					) : null}
					{linkedPanel ? (
						<button
							type="button"
							aria-label={t('linkedObjectPreview.showInPanel')}
							title={t('linkedObjectPreview.showInPanel')}
							onClick={(e) => {
								e.stopPropagation()
								linkedPanel.openLinked({ kind: 'object', id: object.id })
							}}
							className={cn(
								'inline-flex shrink-0 items-center rounded p-1 text-muted-foreground hover:text-foreground',
								// Folded and narrow: the row keeps its room for the title.
								!expanded && 'hidden @sm:inline-flex',
							)}
						>
							<PanelRight size={14} aria-hidden />
						</button>
					) : null}
					<Link
						to="/$workspaceId/objects/$objectId"
						params={{ workspaceId, objectId: object.id }}
						onClick={(e) => e.stopPropagation()}
						className={cn(
							'inline-flex shrink-0 items-center gap-1 rounded px-1 py-1 text-xs text-muted-foreground hover:text-foreground',
							!expanded && 'hidden @sm:inline-flex',
						)}
					>
						<span className="sr-only @sm:not-sr-only">{t('linkedObjectPreview.open')}</span>
						<ArrowUpRight size={13} aria-hidden />
					</Link>
					<button
						type="button"
						aria-expanded={expanded}
						aria-label={
							expanded
								? t('linkedObjectPreview.contractPreview')
								: t('linkedObjectPreview.expandPreview')
						}
						className="inline-flex shrink-0 items-center rounded p-1 text-muted-foreground hover:text-foreground"
					>
						<ChevronDown
							size={14}
							aria-hidden
							className={cn('transition-transform', expanded && 'rotate-180')}
						/>
					</button>
				</div>
				{pageLook ? (
					<>
						<CardPropertiesLine
							className="px-3 pt-3"
							items={[driverText(driver, t), working ? <WorkingMark key="working" /> : null]}
						/>
						<p className="px-3 pt-1 text-sm! font-semibold leading-snug! text-foreground break-words">
							{object.title || t('linkedObjectPreview.untitled')}
						</p>
					</>
				) : null}
				{/* What the object is about, from its metadata: "LinkedIn message · P1". One folded row
				    shows no second line. */}
				{properties.length > 0 && expanded ? (
					<p className={cn('truncate px-3 pt-0.5 text-xs text-muted-foreground')}>
						{properties.join(' · ')}
					</p>
				) : null}
			</div>
			{expanded ? (
				<>
					{note && preview && (delivery ?? 'draft') === 'draft' && !skipped ? (
						<div data-linked-card-note="" className="px-3 pt-2">
							<p className="text-[12.5px] text-foreground">{note.question}</p>
							{note.reason ? (
								<p className="text-[12.5px] text-muted-foreground">{note.reason}</p>
							) : null}
						</div>
					) : null}
					{object.preview ? (
						<div className="px-3 pt-2">
							<ObjectPreviewMeta preview={object.preview} />
						</div>
					) : null}
					{/* The text is a box a person can change; approving saves it and approves what they
					    saw. Any other object: click the text to edit it, saved when you click away.
					    A long draft is cut at about 12 lines with Show all, never a scroll box. */}
					{cardLook ? (
						// The page look: the body at the file page's sizes, cut at about 12 lines with Show all.
						// Click to edit and the chat text style are unchanged.
						shown ? (
							<CardBodyClamp resetKey={shown}>
								<MarkdownContent
									content={shown}
									size="card"
									chatStyle="card"
									editable={canEditBody}
									editorLabel={t('linkedObjectPreview.editTheText')}
									onChange={async (value) => {
										await update.mutateAsync({ id: object.id, data: { content: value } })
									}}
								/>
							</CardBodyClamp>
						) : null
					) : (
						<>
							<div
								ref={preview ? undefined : textRef}
								className={cn(
									'px-3 pt-2 text-[13.5px]',
									!preview && clamped && !editorOpen && 'max-h-76 overflow-hidden',
								)}
							>
								{preview ? (
									<DraftTextEditor
										workspaceId={workspaceId}
										objectId={object.id}
										fallback={shown}
										// A clamped draft is read first (the gate below), so it is edited once opened in full.
										canEdit={canEditText && !cutAtThree}
										// The same box as the text box, so opening the text changes the height and nothing else.
										readOnly={(text) =>
											cutAtThree ? (
												<DraftReadOnlyBox
													text={edit ?? text}
													clamped
													lines={3}
													fade={settledCut}
													textRef={settledRef}
												/>
											) : (
												<DraftReadOnlyBox
													text={edit ?? text}
													clamped={clamped}
													fade={clamped && overflowing}
													textRef={textRef}
												/>
											)
										}
									/>
								) : shown ? (
									<MarkdownContent
										content={shown}
										size="sm"
										chatStyle="card"
										editable={canEditBody}
										editorLabel={t('linkedObjectPreview.editTheText')}
										onChange={async (value) => {
											await update.mutateAsync({ id: object.id, data: { content: value } })
										}}
									/>
								) : null}
							</div>
							{settled && (settledCut || showFullDraft) ? (
								<div className="px-3 pt-1">
									<Button
										type="button"
										variant="link"
										size="sm"
										className="h-auto px-0 py-1 text-xs"
										aria-expanded={showFullDraft}
										onClick={() => setShowFullDraft((value) => !value)}
									>
										{showFullDraft
											? t('linkedObjectPreview.hideDraft')
											: t('linkedObjectPreview.showFullDraft')}
									</Button>
								</div>
							) : null}
							{gated || (overflowing && !clamped) ? (
								<div className="px-3 pt-1">
									<Button
										type="button"
										variant="link"
										size="sm"
										className="h-auto px-0 py-1 text-xs"
										aria-expanded={!gated}
										onClick={() => {
											// A different button, so a tap on Approve after it is its own choice.
											revealedAt.current = 0
											setRevealedHash(gated ? (draftHash ?? null) : null)
										}}
									>
										{gated ? t('linkedObjectPreview.showAll') : t('linkedObjectPreview.showLess')}
									</Button>
								</div>
							) : null}
						</>
					)}
					{preview ? (
						<div
							aria-live="polite"
							className="flex flex-wrap items-center justify-end gap-2 px-3 pb-3 pt-1"
						>
							<CopyButton text={copied} label ariaLabel={t('linkedObjectPreview.copyTheText')} />
							{settled ? (
								<DraftStatusLine
									state={delivery === 'sent' ? 'sent' : approved ? 'approved' : 'declined'}
									at={
										delivery === 'sent' || approved
											? (preview.delivery?.at ?? null)
											: (skippedMessage?.createdAt ?? null)
									}
								/>
							) : delivery === 'sent' ? (
								<span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
									<Check size={13} aria-hidden />
									{t('linkedObjectPreview.sent')}
								</span>
							) : approved ? (
								<span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
									<Check size={13} aria-hidden />
									{t('linkedObjectPreview.approvedWaitingForSend')}
								</span>
							) : skipped ? (
								<span className="text-xs text-muted-foreground">
									{t('linkedObjectPreview.skipped')}
								</span>
							) : (
								<>
									{inChat ? (
										<Button
											type="button"
											variant="outline"
											size="sm"
											disabled={sendMessage.isPending || approve.isPending || update.isPending}
											onClick={skipDraft}
										>
											{t('linkedObjectPreview.skip')}
										</Button>
									) : null}
									<Button
										type="button"
										size="sm"
										disabled={
											!canAct ||
											approve.isPending ||
											update.isPending ||
											sendMessage.isPending ||
											preview.missing.length > 0
										}
										onClick={approveDraft}
									>
										{gated
											? t('linkedObjectPreview.readFullDraftToApprove')
											: t('linkedObjectPreview.approveDraft')}
										<ArrowRight size={14} aria-hidden />
									</Button>
								</>
							)}
						</div>
					) : canAct && nextStatus ? (
						<div className="flex items-center justify-end gap-2 px-3 pb-3 pt-1">
							{shown ? (
								<CopyButton text={shown} label ariaLabel={t('linkedObjectPreview.copyTheText')} />
							) : null}
							<Button
								type="button"
								size="sm"
								disabled={update.isPending}
								onClick={() => moveTo(nextStatus)}
							>
								{t('linkedObjectPreview.moveTo', { status: statusLabel(nextStatus) })}
								<ArrowRight size={14} aria-hidden />
							</Button>
						</div>
					) : shown ? (
						<div className="flex items-center justify-end px-3 pb-3 pt-1">
							<CopyButton text={shown} label ariaLabel={t('linkedObjectPreview.copyTheText')} />
						</div>
					) : null}
				</>
			) : null}
			{update.error ? (
				<p role="alert" className="px-3 pb-2 text-xs text-destructive">
					{t('linkedObjectPreview.couldNotSave', { message: update.error.message })}
				</p>
			) : null}
			{approve.error ? (
				<p role="alert" className="px-3 pb-2 text-xs text-destructive">
					{t('linkedObjectPreview.couldNotApprove', { message: approve.error.message })}
				</p>
			) : null}
		</div>
	)
}

/**
 * What happened to a draft, in one chip and one line: Approved and still sending, Sent, or
 * Declined. The status is read aloud once when it changes (role status).
 */
function DraftStatusLine({
	state,
	at,
}: {
	state: 'approved' | 'sent' | 'declined'
	at: string | null
}) {
	const { t } = useTranslation('chats')
	const time = answeredTime(at)
	const chip =
		state === 'sent'
			? t('linkedObjectPreview.sent')
			: state === 'approved'
				? t('linkedObjectPreview.approved')
				: t('linkedObjectPreview.declined')
	const line =
		state === 'sent'
			? time
				? t('linkedObjectPreview.sentAt', { time })
				: t('linkedObjectPreview.sent')
			: state === 'approved'
				? time
					? t('linkedObjectPreview.sendingApprovedAt', { time })
					: t('linkedObjectPreview.sending')
				: time
					? t('linkedObjectPreview.notSentDeclinedAt', { time })
					: t('linkedObjectPreview.notSent')
	return (
		<output className="mr-auto inline-flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
			<span className="shrink-0 rounded-md bg-secondary px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-secondary-foreground">
				{chip}
			</span>
			<span className="min-w-0 truncate">{line}</span>
		</output>
	)
}

type Driver = ReturnType<typeof useDriver>

function DriverAvatar({ driver }: { driver: Driver }) {
	const { t } = useTranslation('chats')
	if (driver.state === 'known') {
		return (
			<ActorAvatar
				id={driver.actor.id}
				name={driver.actor.name}
				type={driver.actor.type}
				size="sm"
				className="size-4 shrink-0 text-[8px]"
			/>
		)
	}
	if (driver.state === 'none') {
		return (
			<span
				role="img"
				aria-label={t('linkedObjectPreview.unassigned')}
				className="size-4 shrink-0 rounded-full border border-dashed border-border-strong"
			/>
		)
	}
	return <span aria-hidden="true" className="size-4 shrink-0 animate-pulse rounded bg-muted" />
}

/** On a folded card: the driver's avatar, and the Working mark once the card is wide enough. */
function FoldedDriver({ driver, working }: { driver: Driver; working: boolean }) {
	return (
		<span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
			{working ? <WorkingMark className="sr-only @xl:not-sr-only" /> : null}
			{/* Narrow: only a real driver keeps its avatar, so a short title keeps its room. */}
			<span className={cn(driver.state !== 'known' && 'hidden @sm:inline-flex')}>
				<DriverAvatar driver={driver} />
			</span>
		</span>
	)
}

/** The owner as the open card's quiet line says it: the name alone, no label. */
function driverText(driver: Driver, t: TFunction): string | null {
	if (driver.state === 'known') return driver.actor.name
	if (driver.state === 'none') return t('linkedObjectPreview.unassigned')
	if (driver.state === 'gone') return t('leftovers:mergechat.unknownDriver')
	return null
}

/**
 * A link's card. A draft an integration can deliver gets its approval card; any other object gets
 * the reference card (what it is, where it stands, who has it), except in a list, where only a
 * draft is a card. A file is a card once it is known to be previewable. Otherwise `fallback` (the
 * original link or paragraph; nothing for a card that is only ever added) stays, so a link never
 * vanishes. A loop, a trigger or a chat is never a draft: it is a reference card on its own line, a chip
 * (the fallback) in a list, and nothing under a sentence.
 */
export function LinkedCardOrLink({
	workspaceId,
	target,
	conversationId,
	agentId,
	fallback = null,
	label,
	inList = false,
	after = false,
	updated = false,
	first = false,
	draftsAndFiles = true,
}: {
	workspaceId: string
	target: LinkedTarget
	conversationId?: string
	agentId?: string
	fallback?: ReactNode
	/** Text that led the link ("Draft:"); kept above the card once it replaces the link. */
	label?: string
	/** The link stood in a list item. */
	inList?: boolean
	/** The card goes under the sentence that links it: only a draft is drawn. */
	after?: boolean
	/** A draft edited since an earlier message showed it. */
	updated?: boolean
	/** The first card under a message: an object with text is drawn though its link sits in a sentence. */
	first?: boolean
	/** False outside chat: a draft keeps its plain link, with no approval card. */
	draftsAndFiles?: boolean
}) {
	// A link into another workspace is a placeholder, whatever it points at: nothing is fetched,
	// and only a card on its own line is drawn (in a list it stays the chip, under a sentence nothing).
	if (isOtherWorkspace(target, workspaceId)) {
		if (after) return null
		if (inList) return <>{fallback}</>
		return withLabel(
			label,
			<OtherWorkspaceCard
				kind={target.kind}
				otherWorkspaceId={target.workspaceId}
				id={target.id}
			/>,
		)
	}
	if (target.kind === 'agent') {
		if (after) return null
		if (inList) return <>{fallback}</>
		return (
			<AgentCardOrLink
				workspaceId={workspaceId}
				agentId={target.id}
				fallback={fallback}
				label={label}
			/>
		)
	}
	if (target.kind === 'loop' || target.kind === 'trigger' || target.kind === 'chat') {
		if (after) return null
		if (inList) return <>{fallback}</>
		return withLabel(
			label,
			target.kind === 'loop' ? (
				<LoopReferenceCard workspaceId={workspaceId} loopId={target.id} />
			) : target.kind === 'trigger' ? (
				<TriggerReferenceCard workspaceId={workspaceId} triggerId={target.id} />
			) : (
				<ChatReferenceCard workspaceId={workspaceId} chatId={target.id} />
			),
		)
	}
	return target.kind === 'object' ? (
		<ObjectCardOrLink
			workspaceId={workspaceId}
			objectId={target.id}
			conversationId={conversationId}
			agentId={agentId}
			fallback={fallback}
			label={label}
			inList={inList}
			after={after}
			updated={updated}
			first={first}
			draftsAndFiles={draftsAndFiles}
		/>
	) : (
		<FileCardOrLink
			workspaceId={workspaceId}
			fileId={target.id}
			fallback={fallback}
			label={inList ? label : undefined}
		/>
	)
}

/** An agent's card on its own line; an address that points at a person keeps the original link. */
function AgentCardOrLink({
	workspaceId,
	agentId,
	fallback,
	label,
}: {
	workspaceId: string
	agentId: string
	fallback: ReactNode
	label?: string
}) {
	const { data: actors } = useActors(workspaceId, { enabled: true })
	if (actors?.find((a) => a.id === agentId)?.type === 'human') return <>{fallback}</>
	return withLabel(label, <AgentReferenceCard workspaceId={workspaceId} agentId={agentId} />)
}

function withLabel(label: string | undefined, card: ReactNode): ReactNode {
	return label ? (
		<>
			<p>{label}</p>
			{card}
		</>
	) : (
		card
	)
}

/** `MarkdownContent`'s `linkedCards.renderCard`: it cannot import the cards, which render markdown. */
export function renderLinkedCard(
	target: LinkedTarget,
	fallback: ReactNode,
	context: {
		workspaceId: string
		conversationId?: string
		agentId?: string
		label?: string
		inList?: boolean
		after?: boolean
		updated?: boolean
		first?: boolean
		draftsAndFiles?: boolean
	},
): ReactNode {
	return <LinkedCardOrLink {...context} target={target} fallback={fallback} />
}

/**
 * `MarkdownContent`'s `linkedCards` for a surface that is not chat: comments and thread replies
 * (`full`: a card on its own line, a chip in a sentence) and For You cards, the brief drawer and
 * object bodies (`chips`: every link a chip). A draft or file link stays a plain link.
 */
export function outsideChatLinkedCards(
	workspaceId: string,
	mode: 'full' | 'chips',
): LinkedCardsOptions {
	return {
		workspaceId,
		mode,
		draftsAndFiles: false,
		renderCard: renderLinkedCard,
		renderChip: renderLinkedChip,
		renderGithubChip: renderLinkedGithubChip,
	}
}

/**
 * `MarkdownContent`'s `linkedCards.renderGithubChip`: a link to a GitHub pull request or issue, as a
 * chip that opens GitHub. With `lookup` (chat, when the flag is on) the chip also shows the state once read.
 */
export function renderLinkedGithubChip(
	target: GithubTarget,
	href: string,
	context?: { workspaceId: string; lookup: boolean },
): ReactNode {
	return (
		<GithubReferenceChip
			target={target}
			href={href}
			workspaceId={context?.workspaceId}
			lookup={context?.lookup}
		/>
	)
}

/** `MarkdownContent`'s `linkedCards.renderGithubCard`: a GitHub link alone on its line, as its card once the state is read. */
export function renderLinkedGithubCard(
	link: GithubCardLink,
	fallback: ReactNode,
	context: { workspaceId: string },
): ReactNode {
	return <GithubCardOrLink workspaceId={context.workspaceId} link={link} fallback={fallback} />
}

/** `MarkdownContent`'s `linkedCards.renderSettingsChip`: a link to a settings page, as a chip wherever it stands. */
export function renderLinkedSettingsChip(
	target: SettingsTarget,
	context: { workspaceId: string },
): ReactNode {
	return <SettingsReferenceChip workspaceId={context.workspaceId} target={target} />
}

/** `MarkdownContent`'s `linkedCards.renderChip`: a link to an object, loop, trigger, agent or chat inside a sentence, a list, a quote or a table. A draft keeps its link; its card goes under the text. */
export function renderLinkedChip(
	target: LinkedTarget,
	fallback: ReactNode,
	context: { workspaceId: string; cardFollows?: boolean },
): ReactNode {
	if (isOtherWorkspace(target, context.workspaceId)) {
		return (
			<OtherWorkspaceChip kind={target.kind} otherWorkspaceId={target.workspaceId} id={target.id} />
		)
	}
	switch (target.kind) {
		case 'object':
			return (
				<ObjectReferenceChip
					workspaceId={context.workspaceId}
					objectId={target.id}
					fallback={fallback}
					cardFollows={context.cardFollows}
				/>
			)
		case 'loop':
			return (
				<LoopReferenceChip
					workspaceId={context.workspaceId}
					loopId={target.id}
					fallback={fallback}
				/>
			)
		case 'trigger':
			return (
				<TriggerReferenceChip
					workspaceId={context.workspaceId}
					triggerId={target.id}
					fallback={fallback}
				/>
			)
		case 'agent':
			return (
				<AgentReferenceChip
					workspaceId={context.workspaceId}
					agentId={target.id}
					fallback={fallback}
				/>
			)
		case 'chat':
			return (
				<ChatReferenceChip
					workspaceId={context.workspaceId}
					chatId={target.id}
					fallback={fallback}
				/>
			)
		default:
			return fallback
	}
}

function ObjectCardOrLink({
	workspaceId,
	objectId,
	conversationId,
	agentId,
	fallback,
	label,
	inList,
	after,
	updated,
	first,
	draftsAndFiles,
}: {
	workspaceId: string
	objectId: string
	conversationId?: string
	agentId?: string
	fallback: ReactNode
	label?: string
	inList: boolean
	after: boolean
	updated: boolean
	first: boolean
	draftsAndFiles: boolean
}) {
	const { data: object } = useObject(objectId)
	const batched = useContext(BatchedDraftIdsContext).has(objectId)
	// A draft held by the message's batch card is drawn there, so here it is only its link.
	if (batched) return after ? null : <>{fallback}</>
	// Outside chat there is no approval card: a draft stays the link it was.
	if (!draftsAndFiles && showsObjectCard(object, workspaceId)) return <>{fallback}</>
	// A draft keeps today's card, and its lead-in only in a list.
	if (showsObjectCard(object, workspaceId)) {
		return withLabel(
			inList ? label : undefined,
			<LinkedObjectCard
				workspaceId={workspaceId}
				objectId={objectId}
				conversationId={conversationId}
				agentId={agentId}
				updated={updated}
			/>,
		)
	}
	// An object with text, alone on its own line in chat, is its text; so is the first one a
	// sentence links, drawn under the message. See `showsTextCard`.
	if (draftsAndFiles && !inList && (after ? first : true) && showsTextCard(object, workspaceId)) {
		return withLabel(
			label,
			<LinkedObjectCard
				workspaceId={workspaceId}
				objectId={objectId}
				conversationId={conversationId}
				agentId={agentId}
				updated={updated}
			/>,
		)
	}
	// Under a sentence, and in a list, only a draft is a card; any other link there is a chip.
	if (after) return null
	if (inList) return <>{fallback}</>
	return withLabel(label, <ObjectReferenceCard workspaceId={workspaceId} objectId={objectId} />)
}

function FileCardOrLink({
	workspaceId,
	fileId,
	fallback,
	label,
}: {
	workspaceId: string
	fileId: string
	fallback: ReactNode
	label?: string
}) {
	// A list row is a few hundred bytes; the file itself may be megabytes and is fetched by the card.
	const { data } = useFiles(workspaceId, { ids: [fileId] })
	const file = data?.[0]
	if (!file || !isPreviewableFile(file.mimeType)) return <>{fallback}</>
	return withLabel(
		label,
		<FilePreview
			workspaceId={workspaceId}
			fileId={fileId}
			meta={{ name: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes }}
		/>,
	)
}
