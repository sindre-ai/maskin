import { BriefingRow } from '@/components/foryou/briefing-row'
import type { DraftAction } from '@/components/foryou/draft-stack'
import { type DecidedOption, FeedCard } from '@/components/foryou/feed-card'
import { ForYouDisplay, ForYouLive } from '@/components/foryou/foryou-display'
import {
	type FeedMode,
	type ForYouBulkAction,
	ForYouBulkMenu,
	ForYouHeader,
} from '@/components/foryou/foryou-header'
import { OnboardingPromptCard } from '@/components/foryou/onboarding-prompt-card'
import { TakeSuggestedDialog } from '@/components/foryou/take-suggested-dialog'
import { PageHeader } from '@/components/layout/page-header'
import { EmptyState } from '@/components/shared/empty-state'
import { CardSkeleton } from '@/components/shared/loading-skeleton'
import { QueryStateError } from '@/components/shared/query-state'
import { RouteError } from '@/components/shared/route-error'
import { Button } from '@/components/ui/button'
import {
	ResponsiveDialog,
	ResponsiveDialogContent,
	ResponsiveDialogDescription,
	ResponsiveDialogFooter,
	ResponsiveDialogHeader,
	ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { useFeatureFlag } from '@/hooks/use-feature-flag'
import { dismissBodyFor, useDismissForYou, useForYou } from '@/hooks/use-for-you'
import { useMediaQuery } from '@/hooks/use-media-query'
import { useMarkRead } from '@/hooks/use-subscriptions'
import {
	useUpdateUserDisplaySettings,
	useUserDisplaySettings,
} from '@/hooks/use-user-display-settings'
import { trackForyouCardMarkedRead } from '@/lib/analytics'
import {
	type CreateCommentInput,
	type CreateCommentResponse,
	type DisplaySettingsBody,
	type LatestMentionDecisionDraft,
	type UnreadItem,
	api,
} from '@/lib/api'
import { getStoredActor } from '@/lib/auth'
import { cn } from '@/lib/cn'
import { DraftChangedError, approveDraftText } from '@/lib/draft-edits'
import {
	cardHeadline,
	classifyCardKind,
	isInformational,
	isSendingOption,
	recommendedAction,
} from '@/lib/foryou-card-kind'
import {
	FEED_KIND_LABEL,
	type FeedBucket,
	bucketRank,
	dismissableItems,
	feedItemKey,
	feedKindFilter,
	feedKindOf,
	feedTailLabel,
	isObjectlessCard,
} from '@/lib/foryou-feed'
import i18n from '@/lib/i18n'
import { queryKeys } from '@/lib/query-keys'
import { useWorkspace } from '@/lib/workspace-context'
import { CHROME_KEY, isSkipOrHoldLabel } from '@maskin/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { CheckCircle2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

export const Route = createFileRoute('/_authed/$workspaceId/')({
	component: ForYouFeed,
	errorComponent: ({ error }) => <RouteError error={error} />,
})

const UNDO_WINDOW_MS = 15_000

// The persisted display-setting field spells the card mode as `'card'`, while
// the feed's internal FeedMode spells it `'cards'`. These two mappings keep the
// rename in one place so the route and its tests can't drift.
export function foryouViewModeToFeedMode(
	persisted: DisplaySettingsBody['foryouViewMode'],
): FeedMode {
	return persisted === 'list' ? 'list' : 'cards'
}

export function feedModeToForyouViewMode(
	mode: FeedMode,
): NonNullable<DisplaySettingsBody['foryouViewMode']> {
	return mode === 'cards' ? 'card' : 'list'
}

/**
 * For You — the feed (mockup `Maskin For You - Feed v4`).
 *
 * A single scrolling column: the briefing cards, then every unread thread as a
 * card. Cards view expands them all; List view shows one line each until you
 * open one. Nothing leaves the column until it is answered or dismissed.
 */
function ForYouFeed() {
	const { t } = useTranslation('leftovers')
	useDocumentTitle(t('home.foryou.title'))
	const { workspaceId } = useWorkspace()
	const queryClient = useQueryClient()
	const { data, isLoading, isError, error, refetch } = useForYou(workspaceId)
	const items = data?.items ?? []
	const markRead = useMarkRead(workspaceId)
	const dismiss = useDismissForYou(workspaceId)
	// The feed's own scroll container. A card's docked footer roots its shadow
	// observer on this, so "docked to the bottom of the feed" is measured against
	// the feed's viewport, not the window.
	const feedScrollRef = useRef<HTMLDivElement>(null)

	const [filterValue, setTypeFilter] = useState<string | undefined>(undefined)
	const typeFilter = feedKindFilter(filterValue)
	const [filterPills, setFilterPills] = useState(false)
	// Cards opened by hand in List view, threads answered in this sitting, and
	// options taken in this sitting.
	const [openKeys, setOpenKeys] = useState<Set<string>>(() => new Set())
	// Each reply keeps its card and the words sent, so the card can stay in the column as a
	// receipt after the unread query drops it. `answeredEventId` is the thread's last event at
	// the time of the reply: a later one is the agent answering, and the card opens again.
	const [replied, setReplied] = useState<
		Map<string, { item: UnreadItem; text: string; answeredEventId: number }>
	>(() => new Map())
	// A taken option marks the thread read, so the server drops it from the
	// unread feed on the next fetch. The card is kept here with the option that
	// was taken so its green receipt stays in place for the sitting, the way the
	// mockup keeps decided cards in the column.
	const [decided, setDecided] = useState<Map<string, { item: UnreadItem; option: DecidedOption }>>(
		() => new Map(),
	)
	// Taking an option is a real write, and the handlers can be reached twice
	// before a render lands (the `···` menu fires onSelect twice for one click;
	// a bulk list is read from the last render). These refs are read in the same
	// tick, so a second call for the same thing is dropped instead of posting again.
	// Decisions are keyed by card and the ask they answer, so a newer ask on the
	// same thread can still be taken. Stack messages hold the call itself, so a
	// repeat joins the one already sent — from the stack or from the card's own bar.
	const decidingRef = useRef<Set<string>>(new Set())
	const draftCallsRef = useRef<Map<string, Promise<unknown>>>(new Map())
	const [bulkConfirm, setBulkConfirm] = useState<UnreadItem[] | null>(null)
	// The `···` menu's "Dismiss all" asks first (prototype: "Dismiss everything in For you?");
	// the Alt+U shortcut stays direct, and the Undo toast follows either way.
	const [dismissAllConfirm, setDismissAllConfirm] = useState(false)
	const [pendingKeys, setPendingKeys] = useState<Set<string>>(() => new Set())
	// Cards hidden because the reader typed an answer, keyed to the
	// `latest_event_id` they answered. Unlike `pendingKeys`, this hide ends on
	// its own: a newer mention on the same thread (the agent answering) is
	// activity the reader hasn't seen, so the card has to come back.
	const [answeredAt, setAnsweredAt] = useState<Map<string, number>>(() => new Map())

	// Feed mode (cards/list) is persisted per actor under the `__chrome__`
	// sentinel display-settings row — the same store the object-detail sidebar
	// collapse bit uses. First paint defaults to cards, then reconciles to the
	// persisted `foryouViewMode` once the settings query has fetched.
	const settingsQuery = useUserDisplaySettings(workspaceId, CHROME_KEY)
	const upsertSettings = useUpdateUserDisplaySettings(workspaceId)
	const persistedSettings = settingsQuery.data?.settings
	const mode: FeedMode = settingsQuery.isFetched
		? foryouViewModeToFeedMode(persistedSettings?.foryouViewMode)
		: 'cards'

	// The menu can fire onSelect twice for one click (pointer plus focus
	// activation before the controlled value flushes) and fires even when the
	// chosen mode is already active — both would re-upsert the same setting.
	// Dedupe on the last mode written, and skip outright when the requested
	// mode already matches what's shown.
	const lastWrittenModeRef = useRef<FeedMode | null>(null)
	const handleModeChange = useCallback(
		(next: FeedMode) => {
			if (lastWrittenModeRef.current === next) return
			const current: FeedMode = settingsQuery.isFetched
				? foryouViewModeToFeedMode(persistedSettings?.foryouViewMode)
				: 'cards'
			if (current === next) return
			lastWrittenModeRef.current = next
			const nextSettings: DisplaySettingsBody = {
				...(persistedSettings ?? {}),
				foryouViewMode: feedModeToForyouViewMode(next),
			}
			upsertSettings.mutate(
				{ objectType: CHROME_KEY, settings: nextSettings },
				// On failure the optimistic write rolls back, so clear the
				// dedupe ref and let the user retry the same mode.
				{
					onError: () => {
						lastWrittenModeRef.current = null
					},
				},
			)
		},
		[settingsQuery.isFetched, persistedSettings, upsertSettings],
	)

	const onboardingItems = useMemo(
		() => items.filter((item) => item.object?.type === 'onboarding_session'),
		[items],
	)

	// The Chief of Staff's rank is the order: the server returns the list
	// already sorted, so the feed shows it as given. Onboarding sessions keep
	// their own prompt card above it.
	const sortedRegular = useMemo(
		() => items.filter((item) => item.object?.type !== 'onboarding_session'),
		[items],
	)

	const visibleRegular = useMemo(() => {
		if (pendingKeys.size === 0 && answeredAt.size === 0) return sortedRegular
		return sortedRegular.filter((item) => {
			const key = feedItemKey(item)
			if (pendingKeys.has(key)) return false
			const answered = answeredAt.get(key)
			return answered === undefined || (item.latest_event_id ?? 0) > answered
		})
	}, [sortedRegular, pendingKeys, answeredAt])

	const unreadRegular = useMemo(
		() => visibleRegular.filter((item) => item.unread_count > 0),
		[visibleRegular],
	)

	// Chip counts reflect the unread queue regardless of the active filter, so
	// switching filters never makes the other counts disappear.
	const typeCounts = useMemo(() => {
		const counts = new Map<string, number>()
		for (const item of unreadRegular) {
			const kind = feedKindOf(item)
			counts.set(kind, (counts.get(kind) ?? 0) + 1)
		}
		return counts
	}, [unreadRegular])

	const filteredRegular = useMemo(
		() =>
			typeFilter ? unreadRegular.filter((item) => feedKindOf(item) === typeFilter) : unreadRegular,
		[unreadRegular, typeFilter],
	)

	const bucketOf = useCallback(
		(item: UnreadItem): FeedBucket => {
			const key = feedItemKey(item)
			if (decided.has(key)) return 'done'
			const reply = replied.get(key)
			if (reply && (item.latest_event_id ?? 0) <= reply.answeredEventId) return 'waiting'
			// A mention that may be a question stays under the decisions; only a card that
			// asks nothing of the person is an update.
			return isInformational(item) ? 'fyi' : 'needs'
		},
		[decided, replied],
	)

	// The feed is one flat column ordered by bucket — decisions first, then
	// what is waiting on an agent, then FYIs, then what has been handled. Each
	// non-empty bucket gets a heading with its count (see `sections`).
	// Cards decided in this sitting are folded back in, since the unread query
	// has already dropped them.
	const orderedCards = useMemo(() => {
		const live = filteredRegular
		const seen = new Set(live.map(feedItemKey))
		const handled = [...decided.values()]
			.map((entry) => entry.item)
			.filter((item) => !seen.has(feedItemKey(item)))
			.filter((item) => !typeFilter || feedKindOf(item) === typeFilter)
		const answered = [...replied.values()]
			.map((entry) => entry.item)
			.filter((item) => !seen.has(feedItemKey(item)) && !decided.has(feedItemKey(item)))
			.filter((item) => !typeFilter || feedKindOf(item) === typeFilter)
		return [...live, ...handled, ...answered]
			.map((item, index) => ({ item, index }))
			.sort(
				(a, b) => bucketRank(bucketOf(a.item)) - bucketRank(bucketOf(b.item)) || a.index - b.index,
			)
			.map((entry) => entry.item)
	}, [filteredRegular, decided, replied, typeFilter, bucketOf])

	// The ordered column cut into its buckets, so each non-empty one can be headed.
	const sections = useMemo(() => {
		const out: Array<{ bucket: FeedBucket; items: UnreadItem[] }> = []
		for (const item of orderedCards) {
			const bucket = bucketOf(item)
			const last = out[out.length - 1]
			if (last && last.bucket === bucket) last.items.push(item)
			else out.push({ bucket, items: [item] })
		}
		return out
	}, [orderedCards, bucketOf])

	const countOf = (bucket: FeedBucket) =>
		sections.find((section) => section.bucket === bucket)?.items.length ?? 0
	// On a phone the nav row draws the greeting after the menu button, like every other screen.
	// A tablet (768 to 1023px) has no menu button and a nav row too short for the greeting beside
	// Live, Display and New, so it draws the greeting in the page.
	const greetingInPage = useMediaQuery('(min-width: 768px) and (max-width: 1023px)')
	const greeting = greetingFor(getStoredActor()?.name, new Date())
	const lead = leadLine(countOf('needs'), countOf('fyi'))

	// Posting the reply a taken option stands for. It goes out the moment the
	// option is taken — there is no delete-comment endpoint, so a deferred
	// write with an Undo would only be pretending to be reversible.
	const postReply = useMutation({
		mutationFn: (input: CreateCommentInput) => api.events.create(workspaceId, input),
		onSuccess: (_result, input) => {
			queryClient.invalidateQueries({ queryKey: queryKeys.events.byEntity(input.entity_id) })
		},
	})

	// A taken option paints its green receipt before the reply lands, so a
	// failed write has to take the receipt back down — otherwise the card claims
	// an answer was sent that never was.
	const undoDecision = useCallback((key: string) => {
		setDecided((prev) => {
			if (!prev.has(key)) return prev
			const next = new Map(prev)
			next.delete(key)
			return next
		})
	}, [])

	// A card hidden on an optimistic mark-read has to come back the moment the
	// write fails, or the toast's promise that it is still in the feed is a lie
	// — it would sit hidden until some unrelated refetch happened to restore it.
	const restorePending = useCallback((key: string) => {
		setPendingKeys((prev) => {
			if (!prev.has(key)) return prev
			const next = new Set(prev)
			next.delete(key)
			return next
		})
	}, [])

	// Returns whether a mark-read was actually dispatched. An item with no
	// `latest_event_id` has no high-water mark to move, so the request would be
	// meaningless — callers must not hide such a card, or it silently returns
	// on the next refetch.
	//
	// `onFailed` lets a caller put back state that only it knows it took away —
	// un-hiding the card is handled here, but a dismissal that also cleared a
	// decision receipt has to restore that itself, or the card is left in
	// neither `decided` nor the unread list and disappears for good.
	const markItemRead = useCallback(
		(item: UnreadItem, onFailed?: () => void) => {
			// A card with no object has no read position; dismissing resolves its notification.
			const eventId = isObjectlessCard(item) ? 1 : (item.latest_event_id ?? 0)
			if (eventId <= 0) return false
			// `mutateAsync`, not `mutate` with an `onError` callback: these hooks
			// hold ONE mutation observer for the whole feed, and every
			// `observer.mutate()` overwrites the previous call's options and
			// detaches its observer. In a bulk loop that means only the LAST
			// item's callback could ever fire, so every earlier failure would
			// roll back nothing and say nothing. The returned promise is
			// per-mutation, so awaiting it keeps each item's handling its own.
			markRead
				.mutateAsync({
					entityType: item.entity_type,
					entityId: item.entity_id,
					lastEventId: eventId,
				})
				.catch(() => {
					restorePending(feedItemKey(item))
					onFailed?.()
					toast.error(t('home.foryou.toast.markReadFailed'))
				})
			return true
		},
		[markRead, restorePending, t],
	)

	// Dismiss is its own record on the server, separate from the read position that opening
	// a page moves. Returns whether a dismissal was dispatched; a card with nothing to name
	// (no notification, no source comment) cannot be dismissed, so callers must not hide it.
	// Same per-call `mutateAsync` as `markItemRead`, for the same shared-observer reason.
	const dismissItem = useCallback(
		(item: UnreadItem, onFailed?: () => void) => {
			const body = dismissBodyFor(item)
			if (!body) return false
			dismiss.mutateAsync({ body }).catch(() => {
				restorePending(feedItemKey(item))
				onFailed?.()
				toast.error(t('home.foryou.toast.dismissFailed'))
			})
			return true
		},
		[dismiss, restorePending, t],
	)

	// Undo of a dismissal. A batch loops over this, so per-call handling hangs off the promise.
	const undismissItem = useCallback(
		(item: UnreadItem) => {
			const body = dismissBodyFor(item)
			if (!body) return
			dismiss
				.mutateAsync({ body, undo: true })
				.catch(() => toast.error(t('home.foryou.toast.undoFailed')))
		},
		[dismiss, t],
	)

	// One message of a stacked card. The reply names the message by the agent's own
	// key, so the agent can tell which one was sent and which was skipped. It goes
	// under the question like any other answer. Rejects when the reply fails, so the
	// card keeps that message open instead of showing it as dealt with. A message
	// already sent or skipped (or on its way) is not posted again: the repeat gets
	// the first call back.
	const handleDraftAction = useCallback(
		(item: UnreadItem, draft: LatestMentionDecisionDraft, action: DraftAction) => {
			const callKey = draftCallKey(item, draft)
			const existing = draftCallsRef.current.get(callKey)
			if (existing) return existing
			const what = [draft.label ?? 'Message', draft.to ? `to ${draft.to}` : null]
				.filter(Boolean)
				.join(' ')
			const approval = action === 'send' ? approveDraft(draft) : Promise.resolve()
			const call = approval.then(() =>
				postReply.mutateAsync({
					entity_id: item.entity_id,
					content: `${action === 'send' ? 'Send' : 'Skip'}: ${what}${draft.id ? ` (${draft.id})` : ''}`,
					...(item.latest_mention ? { parent_event_id: item.latest_mention.event_id } : {}),
				}),
			)
			draftCallsRef.current.set(callKey, call)
			// A failed call must not block the retry.
			call.catch(() => {
				if (draftCallsRef.current.get(callKey) === call) draftCallsRef.current.delete(callKey)
			})
			return call
		},
		[postReply],
	)

	// Taking an option posts the reply and marks the thread read, which drops
	// the card out of the feed on the next fetch. Until then it shows its green
	// receipt in place.
	const decisionReason = useFeatureFlag('decision-reason')
	const handleDecide = useCallback(
		(item: UnreadItem, option: DecidedOption) => {
			const key = feedItemKey(item)
			const decideKey = `${key}:${item.latest_mention?.event_id ?? item.latest_event_id ?? 0}`
			if (decidingRef.current.has(decideKey)) return
			decidingRef.current.add(decideKey)
			setDecided((prev) => new Map(prev).set(key, { item, option }))
			// Choosing the option that sends is the person's approval of the draft behind the
			// card. It is recorded first, bound to the text they saw, so the agent's send
			// tool can check it. A draft that changed since refuses here and the card reopens.
			const decision = item.latest_mention?.decision
			const sends = isSendingOption(item, option.label)
			// A stacked card may already have had messages sent or skipped one by one.
			// The bar then settles the rest the same way, message by message, so one
			// already sent is not told to send again.
			const stacked = decision?.drafts ?? []
			const settleByMessage =
				sends && stacked.some((draft) => draftCallsRef.current.has(draftCallKey(item, draft)))
			const approval: Promise<unknown> = sends ? approveDraft(decision?.draft) : Promise.resolve()
			// `mutateAsync` for the same reason as `markItemRead`: "Take every
			// suggested option" calls this in a loop over one shared observer,
			// and with call-site callbacks every reply but the last would fail
			// silently behind a green receipt claiming it was sent.
			approval
				.then<unknown>(() =>
					settleByMessage
						? Promise.all(stacked.map((draft) => handleDraftAction(item, draft, 'send')))
						: postReply.mutateAsync({
								entity_id: item.entity_id,
								content: option.label,
								// The answer belongs under the question. Without this it lands as
								// a loose comment on the object, and the agent that asked has to
								// infer from timing which of its asks was just answered.
								...(item.latest_mention ? { parent_event_id: item.latest_mention.event_id } : {}),
							}),
				)
				.then((result) => {
					// A Skip or Hold can carry one optional reason: keep the answer's id so the receipt
					// can offer it.
					const answerId = (result as { id?: unknown } | undefined)?.id
					if (decisionReason && isSkipOrHoldLabel(option.label) && typeof answerId === 'number') {
						setDecided((prev) => {
							const current = prev.get(key)
							if (!current) return prev
							return new Map(prev).set(key, {
								...current,
								option: { ...current.option, answerEventId: answerId },
							})
						})
					}
					// The tap was a status button and the status did not change: say so, or the
					// card disappears and the person thinks it went through.
					const statusAction = (
						result as { status_action?: CreateCommentResponse['status_action'] }
					)?.status_action
					if (statusAction && !statusAction.applied) {
						toast.warning(
							statusAction.reason === 'moved_on'
								? t('home.foryou.toast.statusMovedOn', {
										status: statusAction.current_status ?? t('home.foryou.toast.anotherStatus'),
									})
								: t('home.foryou.toast.statusFailed'),
						)
					}
					// A thread with no high-water mark can't be marked read, so the
					// reply would go out and the card would come back on the next
					// refetch carrying the reader's own answer. Say so rather than
					// leaving a receipt that implies the thread is settled.
					if (!markItemRead(item)) {
						toast.warning(t('home.foryou.toast.replyStayedUnread'))
					}
				})
				.catch((error: unknown) => {
					decidingRef.current.delete(decideKey)
					undoDecision(key)
					toast.error(
						error instanceof DraftChangedError
							? t('home.foryou.toast.draftChanged')
							: t('home.foryou.toast.replyFailed'),
					)
				})
		},
		[decisionReason, handleDraftAction, markItemRead, postReply, undoDecision, t],
	)

	// The last message has been dealt with: the card settles the way a taken option
	// does, but without a further reply, since each message already got its own.
	const handleDraftsDone = useCallback(
		(item: UnreadItem) => {
			setDecided((prev) =>
				new Map(prev).set(feedItemKey(item), {
					item,
					option: { id: 'drafts', label: t('home.foryou.dealtWithEveryMessage') },
				}),
			)
			if (!markItemRead(item)) toast.warning(t('home.foryou.toast.repliesStayedUnread'))
		},
		[markItemRead, t],
	)

	// Typing an answer settles the thread exactly as taking an option does, so
	// the card has to leave the column the same way. The composer has already
	// posted the comment by the time this fires, so the card is hidden
	// optimistically — but only until the thread has a newer mention than the
	// one answered (`answeredAt`), so the agent's answer to this reply still
	// shows up live.
	const handleReplied = useCallback(
		(item: UnreadItem, text: string) => {
			const key = feedItemKey(item)
			setReplied((prev) =>
				new Map(prev).set(key, { item, text, answeredEventId: item.latest_event_id ?? 0 }),
			)
			// A typed reply implies a read — emit here, next to the gesture, so
			// the funnel counts it even if the mark-read call fails.
			trackForyouCardMarkedRead({
				card_kind: classifyCardKind(item),
				card_id: item.entity_id,
			})
			const forget = () => {
				setReplied((prev) => {
					const next = new Map(prev)
					next.delete(key)
					return next
				})
				setAnsweredAt((prev) => {
					if (!prev.has(key)) return prev
					const next = new Map(prev)
					next.delete(key)
					return next
				})
			}
			// Same honesty as a taken option: an unmarkable thread comes back on
			// the next fetch carrying the reader's own answer, so say so rather
			// than implying it is settled. Only hide the card when the mark-read
			// was actually dispatched — otherwise `forget` on failure has
			// nothing meaningful to un-hide.
			if (markItemRead(item, forget)) {
				setAnsweredAt((prev) => new Map(prev).set(key, item.latest_event_id ?? 0))
			} else {
				forget()
				toast.warning(t('home.foryou.toast.replyStayedUnread'))
			}
		},
		[markItemRead, t],
	)

	// Dismissing records a dismissal, not a read: the card leaves the column and stays gone,
	// while opening its page leaves it standing. The mutation fires immediately — waiting
	// for the Undo toast to close before mutating meant navigating away during that window
	// silently dropped the dismissal — and Undo reverses it with a real undismiss.
	// Cards already answered in this sitting go too, receipt and all, so
	// "Dismiss all" always empties what the reader can see.
	const dismissAll = useCallback(
		(targets: UnreadItem[], label: string) => {
			if (targets.length === 0) return
			// Only cards whose dismissal actually went out may be hidden. A card
			// that couldn't be dismissed stays in the column rather than vanishing
			// and reappearing on the next refetch.
			//
			// A dismissed card that already carried a receipt is cleared out of
			// `decided` below, and the server has already dropped it from the list
			// — so if the dismissal then fails, nothing else would bring it back.
			// Restore its receipt alongside the un-hide.
			const decidedBefore = decided
			const dismissed = targets.filter((item) => {
				const marked = dismissItem(item, () => {
					const key = feedItemKey(item)
					const decision = decidedBefore.get(key)
					if (!decision) return
					setDecided((prev) => (prev.has(key) ? prev : new Map(prev).set(key, decision)))
				})
				// One `foryou_card_marked_read` per successfully-dismissed item —
				// bulk dismiss is the reader saying "read" for every card that
				// actually leaves the column. Skips items that couldn't be dismissed
				// so the analytics volume matches what the reader actually cleared.
				if (marked) {
					trackForyouCardMarkedRead({
						card_kind: classifyCardKind(item),
						card_id: item.entity_id,
					})
				}
				return marked
			})
			if (dismissed.length === 0) {
				toast.error(t('home.foryou.toast.dismissManyFailed'))
				return
			}
			const keys = new Set(dismissed.map(feedItemKey))
			setPendingKeys((prev) => new Set([...prev, ...keys]))
			// Undo has to put back everything the dismissal took, receipts
			// included — a decided card restored as undecided would re-offer its
			// options and let the reader post the same reply twice.
			const restoredDecisions = [...decided].filter(([key]) => keys.has(key))
			const restoredReplied = [...replied].filter(([key]) => keys.has(key))
			setDecided((prev) => {
				if (restoredDecisions.length === 0) return prev
				const next = new Map(prev)
				for (const key of keys) next.delete(key)
				return next
			})
			setReplied((prev) => {
				if (restoredReplied.length === 0) return prev
				const next = new Map(prev)
				for (const key of keys) next.delete(key)
				return next
			})

			toast(label, {
				duration: UNDO_WINDOW_MS,
				action: {
					label: t('home.foryou.undo'),
					onClick: () => {
						for (const item of dismissed) undismissItem(item)
						setPendingKeys((prev) => {
							const next = new Set(prev)
							for (const key of keys) next.delete(key)
							return next
						})
						if (restoredDecisions.length > 0) {
							setDecided((prev) => new Map([...prev, ...restoredDecisions]))
						}
						if (restoredReplied.length > 0) {
							setReplied((prev) => new Map([...prev, ...restoredReplied]))
						}
					},
				},
			})
		},
		[decided, replied, dismissItem, undismissItem, t],
	)

	// "Take every suggested option" — the recommended answer on every card that
	// still has one open, taken in one go through the same reverse window a
	// single card gets. Only cards where the agent actually named a
	// recommendation: a plain mention has nothing to take, and a decision without
	// one cannot be posted (the API rejects it). An option that sends a message is
	// never part of the bulk path: it is approved on its own card, where the
	// real recipient is visible.
	const openCards = useMemo(
		() =>
			filteredRegular.filter(
				(item) => bucketOf(item) === 'needs' && classifyCardKind(item) !== 'thread',
			),
		[filteredRegular, bucketOf],
	)
	const suggested = useMemo(() => {
		const targets: Array<{
			item: UnreadItem
			option: NonNullable<ReturnType<typeof recommendedAction>>
		}> = []
		let leftOut = 0
		for (const item of openCards) {
			const option = recommendedAction(item)
			if (!option) continue
			if (isSendingOption(item, option.label)) leftOut += 1
			else targets.push({ item, option })
		}
		return { targets, leftOut }
	}, [openCards])

	const takeSuggested = useCallback(() => {
		const confirmed = bulkConfirm ?? []
		setBulkConfirm(null)
		for (const item of confirmed) {
			const option = recommendedAction(item)
			if (!option || isSendingOption(item, option.label) || bucketOf(item) !== 'needs') continue
			handleDecide(item, { id: option.id, label: option.label })
		}
	}, [bulkConfirm, bucketOf, handleDecide])

	// A bulk dismiss never takes a card that is waiting on the person.
	const dismissable = useMemo(
		() => dismissableItems(orderedCards, bucketOf),
		[orderedCards, bucketOf],
	)

	const bulkActions: ForYouBulkAction[] = [
		{
			id: 'suggested',
			label: t('home.foryou.bulk.takeSuggested'),
			count: suggested.targets.length,
			onSelect: () => {
				if (suggested.targets.length > 0) setBulkConfirm(suggested.targets.map((t) => t.item))
			},
		},
		{
			id: 'all',
			label: t('home.foryou.bulk.dismissAll'),
			count: dismissable.length,
			destructive: true,
			onSelect: () => setDismissAllConfirm(true),
		},
	]

	// Alt+U mirrors the `···` menu's "Dismiss all" — power-user keyboard access
	// alongside the click target.
	useEffect(() => {
		function onKeydown(event: KeyboardEvent) {
			if (!isMarkAllReadShortcut(event)) return
			event.preventDefault()
			dismissAll(dismissable, t('home.foryou.allCaughtUp'))
		}
		window.addEventListener('keydown', onKeydown)
		return () => window.removeEventListener('keydown', onKeydown)
	}, [dismissAll, dismissable, t])

	// One header for the loading skeleton and the loaded feed: the shell reads its gutter and
	// actions from it, so a header that arrives late shifts the whole page sideways.
	const pageHeader = (
		<PageHeader
			gutter="wide"
			title={greeting}
			// On a tablet the Live and Display buttons take the nav row, so the greeting moves into the page.
			hideTitle={greetingInPage}
			// On a phone the buttons drop to a second line rather than squeezing the greeting.
			wrapActions
			scrollLocked
			actions={
				<>
					<ForYouLive />
					<ForYouDisplay
						mode={mode}
						onModeChange={handleModeChange}
						typeFilter={typeFilter}
						onTypeFilterChange={setTypeFilter}
						unreadCount={unreadRegular.length}
						typeCounts={typeCounts}
						filterPills={filterPills}
						onFilterPillsChange={setFilterPills}
					/>
				</>
			}
		/>
	)

	if (isLoading) {
		return (
			<div className="flex flex-1 min-w-0 flex-col space-y-4" data-testid="foryou-feed-root">
				{pageHeader}
				<CardSkeleton />
				<CardSkeleton />
				<CardSkeleton />
			</div>
		)
	}

	// A failed unread fetch must never fall through to the empty-feed tail —
	// "You're caught up" would tell the reader nothing is waiting when the feed
	// simply didn't load.
	if (isError) {
		return (
			<div className="flex flex-1 min-w-0 flex-col" data-testid="foryou-feed-root">
				<QueryStateError
					title={t('home.foryou.loadFailed')}
					error={error instanceof Error ? error : new Error('Unknown error')}
					onRetry={() => refetch()}
				/>
			</div>
		)
	}

	// The tail rule closes an *empty* column — it says why there is nothing to
	// read. With cards on the page it is noise, so it isn't drawn at all.
	const feedIsEmpty = orderedCards.length === 0 && onboardingItems.length === 0
	// An empty, unfiltered feed already says so in the centred message below, so the lead
	// line ("You are clear") would repeat it.
	const showLead = !(feedIsEmpty && !typeFilter)
	const tail = feedIsEmpty
		? feedTailLabel({
				filtered: Boolean(typeFilter),
				kindLabel: typeFilter ? FEED_KIND_LABEL[typeFilter] : undefined,
			})
		: null

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2" data-testid="foryou-feed-root">
			{pageHeader}

			<ForYouHeader
				unreadCount={unreadRegular.length}
				typeFilter={typeFilter}
				onTypeFilterChange={setTypeFilter}
				typeCounts={typeCounts}
				filterPills={filterPills}
				bulkActions={bulkActions}
				hideMenu={sections.length > 0 || feedIsEmpty}
			/>

			{bulkConfirm && (
				<TakeSuggestedDialog
					targets={bulkConfirm.flatMap((item) => {
						const option = recommendedAction(item)
						return option
							? [{ key: feedItemKey(item), title: cardHeadline(item), optionLabel: option.label }]
							: []
					})}
					leftOut={suggested.leftOut}
					onConfirm={takeSuggested}
					onCancel={() => setBulkConfirm(null)}
				/>
			)}

			{dismissAllConfirm && (
				<ResponsiveDialog open onOpenChange={(open) => !open && setDismissAllConfirm(false)}>
					<ResponsiveDialogContent>
						<ResponsiveDialogHeader>
							<ResponsiveDialogTitle>{t('home.foryou.dismissAllTitle')}</ResponsiveDialogTitle>
							<ResponsiveDialogDescription>
								{t('home.foryou.dismissAllDescription')}
							</ResponsiveDialogDescription>
						</ResponsiveDialogHeader>
						<ResponsiveDialogFooter>
							<Button variant="outline" onClick={() => setDismissAllConfirm(false)}>
								{t('home.foryou.cancel')}
							</Button>
							<Button
								onClick={() => {
									setDismissAllConfirm(false)
									dismissAll(dismissable, t('home.foryou.allCaughtUp'))
								}}
							>
								{t('home.foryou.bulk.dismissAll')}
							</Button>
						</ResponsiveDialogFooter>
					</ResponsiveDialogContent>
				</ResponsiveDialog>
			)}

			<div
				ref={feedScrollRef}
				className="-ml-1 min-h-0 w-[calc(100%+0.25rem)] flex-1 overflow-y-auto px-1 pb-14"
			>
				<div className="flex w-full flex-col">
					{greetingInPage ? <h1 className="page-title pb-2">{greeting}</h1> : null}
					{showLead && (
						<p
							className="max-w-[520px] pb-6 text-[17px] leading-[1.5] text-muted-foreground"
							data-testid="foryou-greeting"
						>
							{lead}
						</p>
					)}

					{/* Outside the width-capped column below, so the cards run to the page edge instead of clipping at the column. */}
					<BriefingRow workspaceId={workspaceId} />

					{onboardingItems.length > 0 && (
						<div className="mt-3 space-y-3">
							{onboardingItems.map((item) => (
								<OnboardingPromptCard
									key={feedItemKey(item)}
									workspaceId={workspaceId}
									item={item}
								/>
							))}
						</div>
					)}

					<div className="flex flex-col gap-8 pt-1.5">
						{sections.map(({ bucket, items: sectionItems }, sectionIndex) => (
							<section
								key={bucket}
								aria-labelledby={`foryou-section-${bucket}`}
								data-testid={`foryou-section-${bucket}`}
								className="flex flex-col gap-2"
							>
								<div className="flex items-center justify-between gap-2 pb-1.5">
									<h2
										id={`foryou-section-${bucket}`}
										className="whitespace-nowrap text-[20px] font-bold tracking-[-0.03em] text-foreground"
									>
										{sectionLabel(bucket)}
									</h2>
									{sectionIndex === 0 && <ForYouBulkMenu bulkActions={bulkActions} />}
									{bucket === 'fyi' && (
										<Button
											variant="ghost"
											size="sm"
											onClick={() => dismissAll(sectionItems, t('home.foryou.markedAsRead'))}
										>
											{t('home.foryou.markAllRead')}
										</Button>
									)}
								</div>
								<div className={cn('flex flex-col', mode === 'cards' ? 'gap-4' : 'gap-[7px]')}>
									{sectionItems.map((item) => {
										const key = feedItemKey(item)
										return (
											<FeedCard
												key={key}
												workspaceId={workspaceId}
												item={item}
												expanded={mode === 'cards' || openKeys.has(key)}
												onToggleExpanded={
													mode === 'cards'
														? undefined
														: () =>
																setOpenKeys((prev) => {
																	const next = new Set(prev)
																	if (next.has(key)) next.delete(key)
																	else next.add(key)
																	return next
																})
												}
												decided={decided.get(key)?.option ?? null}
												onDecide={(option) => handleDecide(item, option)}
												onDraftAction={(draft, action) => handleDraftAction(item, draft, action)}
												onDraftsDone={() => handleDraftsDone(item)}
												replied={replied.has(key) && bucketOf(item) === 'waiting'}
												repliedText={replied.get(key)?.text}
												onReplied={(text) => handleReplied(item, text)}
												onMarkRead={() => dismissAll([item], t('home.foryou.markedAsRead'))}
												scrollRootRef={feedScrollRef}
											/>
										)
									})}
								</div>
							</section>
						))}
					</div>

					{tail && (
						<EmptyState
							icon={<CheckCircle2 size={24} aria-hidden="true" />}
							title={tail}
							description={typeFilter ? t('home.foryou.emptyFiltered') : t('home.foryou.emptyHint')}
							action={
								typeFilter ? (
									<Button variant="outline" size="sm" onClick={() => setTypeFilter(undefined)}>
										{t('home.foryou.showEverything')}
									</Button>
								) : undefined
							}
						/>
					)}
				</div>
			</div>
		</div>
	)
}

const SECTION_KEY: Record<FeedBucket, string> = {
	needs: 'home.foryou.section.needs',
	waiting: 'home.foryou.section.waiting',
	fyi: 'home.foryou.section.fyi',
	done: 'home.foryou.section.done',
}

function sectionLabel(bucket: FeedBucket): string {
	return i18n.t(SECTION_KEY[bucket], { ns: 'leftovers' })
}

export function greetingFor(name: string | undefined, now: Date): string {
	const hour = now.getHours()
	const part = i18n.t(
		hour < 5
			? 'home.foryou.greeting.night'
			: hour < 12
				? 'home.foryou.greeting.morning'
				: hour < 18
					? 'home.foryou.greeting.afternoon'
					: 'home.foryou.greeting.evening',
		{ ns: 'leftovers' },
	)
	const first = name?.trim().split(/\s+/)[0]
	return first ? i18n.t('home.foryou.greeting.named', { ns: 'leftovers', part, name: first }) : part
}

export function leadLine(decisions: number, updates: number): string {
	if (decisions > 0) {
		return i18n.t('home.foryou.lead.decisions', { ns: 'leftovers', count: decisions })
	}
	if (updates > 0) return i18n.t('home.foryou.lead.updates', { ns: 'leftovers', count: updates })
	return i18n.t('home.foryou.lead.clear', { ns: 'leftovers' })
}

// One message of a stacked card, per ask: the key the stack and the card's own bar share.
function draftCallKey(item: UnreadItem, draft: LatestMentionDecisionDraft): string {
	const ask = item.latest_mention?.event_id ?? item.latest_event_id ?? 0
	return `${feedItemKey(item)}:${ask}:${draft.id ?? draft.object_id ?? draft.label ?? draft.to ?? ''}`
}

// Records the person's approval of the object behind a draft, bound to the text the card
// showed. A text the person edited on the card is saved first and approved by the hash of the
// saved text, in the same step (the step the chat card takes too: see `approveDraftText`).
// A draft without a preview (plain text on the card) has nothing to approve and resolves
// once saved; the reply to the agent is what carries the decision for those.
async function approveDraft(draft: LatestMentionDecisionDraft | undefined): Promise<void> {
	if (draft) await approveDraftText(draft)
}

// Shared keydown guard for the `Alt+U` For You bulk-dismiss shortcut. Alt on
// PC == Option on Mac; ignores keystrokes inside inputs/textareas/contenteditable
// so it never hijacks typing.
export function isMarkAllReadShortcut(event: KeyboardEvent): boolean {
	if (!event.altKey) return false
	if (event.metaKey || event.ctrlKey) return false
	// event.key on Alt-modified keys can be 'u', 'U', or a dead-key composition
	// (e.g. macOS emits '¨' for Option+U); event.code is layout-independent.
	if (event.code !== 'KeyU') return false
	const target = event.target
	if (target instanceof HTMLInputElement) return false
	if (target instanceof HTMLTextAreaElement) return false
	if (target instanceof HTMLSelectElement) return false
	if (target instanceof HTMLElement) {
		if (target.isContentEditable) return false
		const editable = target.getAttribute('contenteditable')
		if (editable === '' || editable === 'true' || editable === 'plaintext-only') {
			return false
		}
	}
	return true
}
