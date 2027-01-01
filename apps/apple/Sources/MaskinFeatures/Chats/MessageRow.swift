import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

/// A divider line (spec 7 §3): the label in mono 11pt between two 1pt rules. Day labels are `ink5`
/// on `line` rules; the NEW marker is `sigInk` on `sigHi` rules. A system line ("Sebastian added
/// CPO") is centred grey text with no rules.
struct ThreadDivider: View {
	let label: String
	/// Colours the label (the NEW marker); nil keeps the quiet day style.
	var tint: Color?
	var ruleTint: Color?
	/// False for a system line: centred text with no rules.
	var ruled = true

	var body: some View {
		HStack(spacing: MaskinSpace.s5) {
			if ruled { line }
			if ruled {
				// The shared section-label style: sentence case, sans, no tracking. The label arrives
				// in the case it should be read ("Wed, 16 Dec").
				Text(label).font(MaskinTypeface.sans(MaskinFontSize.t13, weight: .semibold, relativeTo: .footnote))
					.foregroundStyle(tint ?? MaskinColor.ink5).lineLimit(1)
			} else {
				Text(label).maskinText(.caption).foregroundStyle(MaskinColor.inkPlaceholder).lineLimit(2)
					.multilineTextAlignment(.center)
					.frame(maxWidth: .infinity)
			}
			if ruled { line }
		}
		.padding(.vertical, MaskinSpace.s3)
		.accessibilityElement(children: .combine)
		.accessibilityAddTraits(.isHeader)
	}

	private var line: some View {
		Rectangle().fill(ruleTint ?? MaskinSurface.line).frame(height: 1)
	}

	/// The New divider above the first unread message.
	static func unread(count: Int) -> ThreadDivider {
		ThreadDivider(label: L10n.tr("New"), tint: MaskinColor.sigInk, ruleTint: MaskinColor.sigHi)
	}
}

/// A system line in the chat ("Sales Rep sent the connection request"): a small teal marker, the
/// words, and the time on the right. Not a bubble and not a divider.
struct SystemLine: View {
	let message: ChatMessage

	var body: some View {
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
			RoundedRectangle(cornerRadius: MaskinSpace.s1, style: .continuous)
				.fill(MaskinColor.sig)
				.frame(width: MaskinSpace.s3 + 1, height: MaskinSpace.s3 + 1)
				.accessibilityHidden(true)
			Text(message.content)
				.maskinText(.caption)
				.foregroundStyle(MaskinColor.ink5)
				.frame(maxWidth: .infinity, alignment: .leading)
			if let time = message.createdAt {
				RelativeTime(time, style: .clock)
					.font(MaskinTypeface.sans(MaskinFontSize.t11, relativeTo: .caption2))
					.foregroundStyle(MaskinColor.inkPlaceholder)
			}
		}
		.padding(.vertical, MaskinSpace.s4)
		.accessibilityElement(children: .combine)
	}
}

/// Your tagged people under your message, each with where they stand: Working, Replied, Waiting for Sam.
struct MentionStateLine: View {
	let chips: [MentionStateChip]

	var body: some View {
		if !chips.isEmpty {
			ChipFlow {
				ForEach(chips, id: \.id) { (chip: MentionStateChip) in
					Text(chip.label)
						.maskinText(.caption).fontWeight(.semibold)
						.foregroundStyle(chip.state == .working ? MaskinColor.sigInk : MaskinColor.ink4)
						.padding(.horizontal, MaskinSpace.s5)
						.frame(minHeight: MaskinSpace.s12 + MaskinSpace.s2)
						.background(MaskinSurface.fill, in: Capsule())
				}
			}
			.frame(maxWidth: .infinity, alignment: .trailing)
			.accessibilityElement(children: .combine)
		}
	}
}

/// "You mentioned Relay" / "Mentioned Relay, Sam".
struct MentionLine: View {
	let names: [String]
	let isOwn: Bool

	var body: some View {
		if !names.isEmpty {
			HStack(spacing: MaskinSpace.s2) {
				Image(systemName: "at").accessibilityHidden(true)
				Text(
					isOwn
						? L10n.tr("You mentioned {{names}}", ["names": names.joined(separator: ", ")])
						: L10n.tr("Mentioned {{names}}", ["names": names.joined(separator: ", ")]))
					.lineLimit(2)
			}
			.maskinText(.caption)
			.foregroundStyle(MaskinColor.sigInk)
			.accessibilityElement(children: .combine)
		}
	}
}

/// One message as a spec 7 bubble. An agent's: plain text on the page (v3), no bubble, avatar or
/// time, with its name above the first of a run only in a chat with several agents (it opens the
/// agent's page). Another person's: a `card` bubble with the tail top-left, full width, with the 24pt
/// avatar + name + time header on the first of a run;
/// yours: an ink bubble with the tail bottom-right, at most 82% wide, with the status line under
/// your newest one. A quote sits at the top of the bubble and `edited` inside it; pictures and
/// files sit outside it, above, and a message with no words has no bubble. Long-press opens the actions with a preview; swiping right starts a reply. An agent's
/// question renders as a decision card under its bubble. Tagged `@Name`s are bold in the text.
struct MessageRow: View {
	let message: ChatMessage
	let isOwn: Bool
	let showsAuthor: Bool
	/// More than one agent can speak here (`AgentRowStyle.namesAgents`): an agent's first message
	/// of a run carries its name. In a one-to-one chat the title already says who it is.
	var namesAgent = false
	/// The last message of a run by its author: an agent's carries its time under the words.
	var endsRun = true
	var mentionNames: [String] = []
	/// Where each tagged person stands; shown under your own message in place of the caption.
	var mentionChips: [MentionStateChip] = []
	/// The tagged people (id and full name). Their `@Name` in the text is shown bold.
	var mentions: [(id: String, name: String)] = []
	/// What the human picked, once this question has been answered.
	var questionAnswers: [ChatQuestionAnswer.Answer]?
	/// Who answered that question, and when; the summary row under it shows both.
	var questionNote: ChatQuestionState.Note?
	/// A send in flight, a failed send or a refused tap on this question's card.
	var questionStatus: ChatQuestionCardStatus = .none
	/// The question is open and shown on the Waiting for you card instead.
	var questionOnCard = false
	/// Set only on your newest message.
	var sendStatus: MessageSendStatus?
	var messageOverride = MessageOverride()
	var isPinned = false
	var versionsLocked = false
	/// The agent is running right now (header avatar ring).
	var working = false
	var actions = MessageMenuActions()
	var onRetrySend: () -> Void = {}
	/// Swipe right (and the menu's Reply) start a reply; nil when there is nothing to quote.
	var onReply: (() -> Void)?
	/// Tap on the quote inside a reply: scroll to the message it quotes. Nil when it is not in the chat.
	var onQuoteTap: (() -> Void)?
	/// The thread under this message, when it has replies; the pill under the bubble opens it.
	var threadSummary: ThreadSummary?
	var onOpenThread: () -> Void = {}
	/// Tap on an emoji chip under the bubble (add or take back).
	var onToggleReaction: (String) -> Void = { _ in }
	var onAnswer: ([Int: [String]]) -> Void = { _ in }
	var onDismissQuestion: (() -> Void)?
	/// The person's answer to a Keychain card (allow or not now), posted into the chat.
	var onKeychainReply: (String, ChatSendMetadata) -> Void = { _, _ in }
	/// An intro's send step tapped: send its words, noting which step it was.
	/// Nil where the screen cannot send a step (a thread), so the buttons are not drawn at all rather
	/// than drawn and dead.
	var onSendStep: ((_ prompt: String, _ introMessageID: Int, _ index: Int) -> Void)?
	/// An intro's fill step tapped: put its prompt in the message box.
	var onFillStep: ((String) -> Void)?
	/// The steps are on offer only until a person has written after the intro.
	var introStepsOpen = true
	/// How a person already answered an agent's card in this message (read from the chat).
	var cardOutcome: ChatCardAnswer.Outcome?
	/// The agents in this chat, who may use a credential saved from a Keychain card.
	var chatAgents: [ChatParticipant] = []
	var onSelectVersion: (Int) -> Void = { _ in }
	/// A person approved a draft shown as a card in this message: its title and the text approved.
	/// The thread tells the agent.
	var onApprovedDraft: (_ title: String?, _ body: String) -> Void = { _, _ in }
	/// A person approved several drafts of this message with one tap on its batch card. The thread tells
	/// the agent once.
	var onApprovedDraftBatch: (_ result: LinkedBatchResult) -> Void = { _ in }
	/// A person already skipped the draft in this message (read from the chat), so its card says so
	/// after a reload.
	var draftSkipped = false
	/// A person skipped a draft shown as a card in this message. The thread tells the agent. Nil
	/// where the screen cannot send it, so the Skip button is not drawn.
	var onSkippedDraft: (() -> Void)?
	/// For each target the conversation links to, the message that links it first
	/// (`LinkedConversationItems.firstMentions`): an object is a card there and a link in later
	/// messages. Empty where the conversation is not known (previews, a thread of replies).
	var cardOwners: [String: String] = [:]
	/// The sender took a link preview off (true) or put it back with Undo (false). Nil where the screen cannot
	/// save that, so the card has no Remove preview button.
	var onSetPreviewRemoved: (@MainActor (_ address: String, _ removed: Bool) async -> Bool)?
	@Environment(\.linkedItems) private var linked
	@Environment(\.markdownInternalLinkInfo) private var linkInfo
	@Environment(\.githubPreviews) private var github
	/// Present in the app; lets an agent's avatar and name open its page. Absent in previews and tests.
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@State private var rowWidth: CGFloat = 0

	/// An emoji-only message is set large; it follows Dynamic Type like the text around it.
	@ScaledMetric(relativeTo: .largeTitle) private var emojiSize: CGFloat = 44

	var body: some View {
		Group {
			if let key = savedKey {
				RedactedKeyRow(message: message, keyName: key.name)
			} else if isOwn {
				own
			} else {
				theirs
			}
		}
		.onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { rowWidth = $0 }
		// A GitHub chip turns into a taller card when the server answers: keep the reader's place if this row is
		// above what they are looking at.
		.holdingPositionForGitHub(mayHaveGitHubLink)
		.accessibilityElement(children: .contain)
		// The plain agent row draws no avatar or time, so VoiceOver reads who wrote it and when.
		.accessibilityLabelIf(
			plainAgent ? AgentRowStyle.spokenSender(name: message.actorName, date: message.createdAt) : nil
		)
		.accessibilityActions {
			ForEach(menuActions.entries, id: \.item) { entry in
				Button(entry.title) { menuActions.run(entry.item) }
			}
		}
	}

	/// The long-press actions. An agent's plain words have no avatar or name row to tap, so every
	/// one of them (1:1 or group, first of a run or not) also offers "Open <agent>" here.
	private var menuActions: MessageMenuActions {
		guard plainAgent, let runtime else { return actions }
		var menu = actions
		menu.onOpenAgent = { runtime.openAgent(message.actorID) }
		menu.openAgentTitle = L10n.tr("Open {{name}}", ["name": message.actorName])
		return menu
	}

	/// An agent's message is plain text on the page; a person's other than yours keeps the bubble.
	private var shape: AgentRowStyle.Row {
		AgentRowStyle.row(author: message.author, showsAuthor: showsAuthor, namesAgent: namesAgent, endsRun: endsRun)
	}
	private var plainAgent: Bool { !shape.bubble }

	private var shownText: String { messageOverride.text(original: message.contentWithoutIntroTail) }
	private var quote: QuotedReply? { QuotedReply.parse(shownText) }
	private var bodyText: String { quote?.body ?? shownText }

	/// A message that is only the marker of a saved key: it is drawn as the one calm key row.
	private var savedKey: RedactedKeyMarker.Found? {
		RedactedKeyMarker.find(in: shownText).flatMap { $0.onlyMarker ? $0 : nil }
	}

	/// The body with each tagged `@Name` marked so the renderer draws it bold.
	private var markdownText: String {
		mentions.isEmpty ? bodyText : MentionText.markdown(bodyText, mentions: mentions)
	}

	// MARK: Linked cards

	/// Objects, drafts and pages a message links to are drawn as cards where the link stands alone. A
	/// link in a sentence is a chip; only the first object (the text card) and a draft to approve
	/// also get a card under the bubble. Your own words get object cards only. At most ten objects
	/// are looked up; the links past that stay plain.
	private var linkedTargets: [LinkedTarget] {
		guard linked != nil, message.kind == "message", !message.isEmojiOnly,
			LinkedConversationItems.mayLink(bodyText)
		else { return [] }
		let found = LinkedTarget.extract(from: bodyText)
		return LinkedMessageLayout.lookupTargets(isOwn ? found.filter { $0.kind == .object } : found)
	}

	/// The objects an agent's message links, up to fifty, read for drafts. Past ten, the rest are not
	/// looked up for ordinary cards, but a batch card holds them all.
	private var batchTargets: [LinkedTarget] {
		guard linked != nil, message.author == .agent, message.kind == "message", !message.isEmojiOnly,
			LinkedConversationItems.mayLink(bodyText)
		else { return [] }
		let objects = LinkedTarget.extract(from: bodyText).filter { $0.kind == .object }
		return Array(objects.prefix(LinkedDraftBatch.maxLinkedDrafts))
	}

	/// The drafts of this message that go on batch cards: two or more, in the order the message links
	/// them. One draft keeps its own card.
	private func batchDrafts(in targets: [LinkedTarget]) -> [LinkedBatchDraft] {
		guard let linked else { return [] }
		let drafts = targets.compactMap { target -> LinkedBatchDraft? in
			guard case .draft(let object, let preview)? = linked.item(for: target) else { return nil }
			return LinkedBatchDraft(objectID: object.id, title: object.title, preview: preview)
		}
		return drafts.count >= 2 ? drafts : []
	}

	/// The chat and agent behind this message, so an edit made on a card tells that agent; nil for a
	/// person's own words.
	private var agentChat: ObjectPatchChat? {
		message.author == .agent ? ObjectPatchChat(conversationID: message.conversationID, agentID: message.actorID) : nil
	}

	/// What to draw for the text, or nil when no link in it is a card (the text then renders as it
	/// always did, folding included). At most three cards, across every kind; an object that is a
	/// card in an earlier message of the conversation stays a link here.
	private func linkedLayout(
		for targets: [LinkedTarget], excluding batched: Set<String> = []
	) -> (parts: [LinkedMessagePart], appended: [LinkedTarget])? {
		guard let linked, !targets.isEmpty else { return nil }
		let looked = Set(targets.map(\.key))
		let ownMessage = self.isOwn
		let isCard: (LinkedTarget) -> Bool = { target in
			// A draft held by the message's batch card is drawn there; its link stays a link.
			guard looked.contains(target.key), !batched.contains(target.key), linked.showsCard(target) else { return false }
			// The approval card is for what an agent wrote; a draft you link is a link.
			if ownMessage, case .draft? = linked.item(for: target) { return false }
			return true
		}
		var skipping = Set(
			targets.filter { target in
				guard target.kind != .file, let owner = cardOwners[target.key], owner != message.id else { return false }
				if case .draft? = linked.item(for: target) { return false }
				return true
			}.map(\.key))
		// An agent this message handed work to is shown by its handoff card, wherever the link sits.
		skipping.formUnion(LinkedMessageLayout.handedOffAgentKeys(message.spawnedSessions))
		let parts = LinkedMessageLayout.parts(
			segments: LinkedMessageSplitter.split(bodyText), isCard: isCard, limit: LinkedMessageLayout.maxCardsPerMessage,
			skipping: skipping)
		let needsAction: (LinkedTarget) -> Bool = { target in
			if case .draft? = linked.item(for: target) { return true }
			return false
		}
		let appended = LinkedMessageLayout.appended(
			message: bodyText, parts: parts, isCard: isCard, skipping: skipping, needsAction: needsAction)
		let hasCardInPlace = parts.contains { if case .card = $0 { true } else { false } }
		return hasCardInPlace || !appended.isEmpty ? (parts, appended) : nil
	}

	/// How a stand-alone link in the text is drawn. A message that places its own cards draws the
	/// object and file links it has no card for (past the three, or already a card above) as inline
	/// links; the thin card stays for the rest.
	private func standaloneStyle(placingCards: Bool) -> @MainActor (URL, String?) -> MarkdownStandaloneLinkStyle {
		{ url, _ in
			let target = LinkedTarget.parse(href: url.absoluteString)
			if placingCards, target != nil { return .inline }
			// A person at an agent address is a plain link, not the thin card of an agent.
			if let target, target.kind == .agent, linked?.state(for: target) == .unavailable { return .inline }
			return .simple
		}
	}

	/// Past ten links (objects and GitHub together) the rest are not looked up, so they read as plain links: the
	/// in-app link info (which would look them up) is withheld for them. A GitHub link past the cap keeps its
	/// plain chip.
	private func cappedLinkInfo(_ targets: [LinkedTarget]) -> (@MainActor (URL) -> MarkdownLinkInfo?)? {
		guard let base = linkInfo else { return nil }
		let objectsCapped = targets.filter({ $0.kind != .file }).count == LinkedMessageLayout.maxObjectLookupsPerMessage
		let allowed = Set(githubLookups(afterObjects: targets).map(\.key))
		guard objectsCapped || mayHaveGitHubLink else { return base }
		let looked = Set(targets.map(\.key))
		return { url in
			if let link = GitHubLink(url: url) {
				return allowed.contains(link.key) ? base(url) : InternalLinkDirectory.plainInfo(for: link)
			}
			if objectsCapped, let target = LinkedTarget.parse(href: url.absoluteString), target.kind != .file,
				!looked.contains(target.key)
			{
				return nil
			}
			return base(url)
		}
	}

	// MARK: GitHub links

	/// A GitHub address in the text may be a card or a chip; one scan for the host keeps ordinary messages free of it.
	private var mayHaveGitHubLink: Bool {
		message.kind == "message" && !message.isEmojiOnly && bodyText.localizedCaseInsensitiveContains("github.com")
	}

	/// The GitHub links the message looks up: what is left of the ten once its object links are counted.
	private func githubLookups(afterObjects targets: [LinkedTarget]) -> [GitHubLink] {
		guard github != nil, mayHaveGitHubLink else { return [] }
		return GitHubLinks.lookups(in: bodyText, objectLookups: targets.filter { $0.kind != .file }.count)
	}

	/// True when the server has answered for the link and the message may look it up: it is drawn as a card.
	private func isGitHubCard(_ link: GitHubLink, allowed: Set<String>) -> Bool {
		allowed.contains(link.key) && github?.preview(for: link) != nil
	}

	private func linkedBody(_ parts: [LinkedMessagePart], askNote: DraftQuestionNote? = nil) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s5) {
			ForEach(parts.enumerated().map { (id: $1.stableID(at: $0), part: $1) }, id: \.id) { entry in
				switch entry.part {
				case .markdown(let text):
					MarkdownContent(
						mentions.isEmpty ? text : MentionText.markdown(text, mentions: mentions), style: .chat,
						hardBreaks: message.author == .human
					)
				case .card(let target):
					LinkedTargetCard(
						target: target, onApproved: onApprovedDraft, onSkipped: onSkippedDraft, skipped: draftSkipped,
						askNote: askNote, agentName: message.actorName, editable: true, chat: agentChat)
				}
			}
		}
		.environment(\.linkedInBubble, true)
	}

	// MARK: Web links

	/// A web address in the text may be a card or a chip; one scan of "://" keeps ordinary messages free of it.
	private var mayHaveWebLink: Bool { message.kind == "message" && !message.isEmojiOnly && bodyText.contains("://") }

	/// The text and cards of a message whose web addresses stand on lines of their own, or nil when none does.
	/// A message that already places Maskin cards keeps its web addresses as chips and plain links.
	private func webCardParts(whenNoLinkedCards noLinkedCards: Bool, targets: [LinkedTarget]) -> [LinkCards.Part]? {
		guard noLinkedCards, mayHaveWebLink else { return nil }
		let allowed = Set(githubLookups(afterObjects: targets).map(\.key))
		return LinkCards.parts(of: bodyText, githubCard: { isGitHubCard($0, allowed: allowed) })
	}

	/// The message is nothing but one web card: it is drawn with no plate, as an object card is.
	private func soleWebCard(in parts: [LinkCards.Part]?) -> String? {
		guard let parts, parts.count == 1, quote == nil, message.attachments.isEmpty, case .card(let address) = parts[0]
		else { return nil }
		return address
	}

	/// Text with each bare web address written as a link to itself, so it draws as a chip.
	private func chipText(_ markdown: String) -> String {
		mayHaveWebLink ? LinkCards.chipMarkdown(markdown) : markdown
	}

	@ViewBuilder
	private func webCard(_ address: String) -> some View {
		if let url = URL(string: address), let link = GitHubLink(url: url), let preview = github?.preview(for: link) {
			LinkedGitHubCard(link: link, preview: preview)
		} else {
			LinkPreviewCard(
				address: address, entries: LinkPreview.entries(in: message.metadata), sentAt: message.createdAt,
				onSetRemoved: removeAction(for: address))
		}
	}

	/// Only the sender can take a preview off, and only where the screen can save it.
	private func removeAction(for address: String) -> (@MainActor (Bool) async -> Bool)? {
		guard isOwn, let handler = onSetPreviewRemoved else { return nil }
		return { removed in await handler(address, removed) }
	}

	private func webBody(_ parts: [LinkCards.Part]) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s5) {
			ForEach(parts.enumerated().map { (id: $0, part: $1) }, id: \.id) { entry in
				switch entry.part {
				case .text(let text):
					MarkdownContent(
						chipText(mentions.isEmpty ? text : MentionText.markdown(text, mentions: mentions)), style: .chat,
						hardBreaks: message.author == .human)
				case .card(let address):
					webCard(address)
				}
			}
		}
		.environment(\.linkedInBubble, true)
	}

	/// The in-app link info, plus a chip for each web address written as the address itself (words the sender linked
	/// stay words and get no info). Past the base info nothing changes for Maskin and GitHub links.
	private func linkInfoWithWeb(
		_ base: (@MainActor (URL) -> MarkdownLinkInfo?)?
	) -> (@MainActor (URL) -> MarkdownLinkInfo?)? {
		guard mayHaveWebLink else { return base }
		let chips = LinkCards.chipAddresses(in: bodyText)
		guard !chips.isEmpty else { return base }
		return { url in
			if let info = base?(url) { return info }
			let address = url.absoluteString
			guard chips.contains(address) else { return nil }
			return MarkdownLinkInfo(symbol: "globe", kindLabel: L10n.tr("Link"), title: LinkCards.shortAddress(address), leavesApp: true)
		}
	}

	/// The "Mentioned X" caption only names people the words do not show; a tag in the text is
	/// already bold there, so repeating it below would say the same thing twice.
	private var untaggedNames: [String] {
		let names = mentions.isEmpty ? mentionNames : mentions.map(\.name)
		return MentionText.untagged(names, in: message.content)
	}

	// MARK: Mine

	/// Your message is only a link into Maskin (shown as a card) or only an emoji: no bubble.
	private func hasOwnSurface(placingCards: Bool) -> Bool {
		if message.isEmojiOnly { return true }
		// A link the app cannot draw as a card (a chat, an agent, an object it cannot read) keeps
		// the thin card, as before.
		if !placingCards, let link = MarkdownStandaloneLink.match(message.content), linkInfo?(link.url) != nil {
			return true
		}
		return false
	}

	/// The target when the message is nothing but one link drawn as a card.
	private func soleCardTarget(in parts: [LinkedMessagePart]?, appended: [LinkedTarget]) -> LinkedTarget? {
		guard let parts, parts.count == 1, appended.isEmpty, quote == nil, message.attachments.isEmpty,
			case .card(let target) = parts[0]
		else { return nil }
		return target
	}

	/// Pictures and files come first, outside the bubble; a message that is only attachments has no
	/// bubble at all.
	/// "Developer · 10:42" for the image viewer.
	private var attachmentCaption: String {
		let time = message.createdAt?.formatted(date: .omitted, time: .shortened)
		return [message.actorName, time].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
	}

	private var attachmentsOnly: Bool {
		!message.attachments.isEmpty && quote == nil && bodyText.isEmpty && !message.isErrorReply
	}

	/// Your attachments are uploading while the message is on its way, and failed with it.
	private var ownTransfer: AttachmentTransfer {
		if message.isFailed { return .failed }
		return message.isPending ? .uploading(progress: nil) : .ready
	}

	private var own: some View {
		// Read once per evaluation: finding the links costs a scan of the text.
		let targets = linkedTargets
		let layout = linkedLayout(for: targets)
		let placingCards = layout != nil
		let webParts = webCardParts(whenNoLinkedCards: layout == nil, targets: targets)
		// Only a link, drawn as a card: the card is the message, right aligned, no bubble.
		let soleCard = soleCardTarget(in: layout?.parts, appended: layout?.appended ?? [])
		let soleWeb = soleWebCard(in: webParts)
		return VStack(alignment: .trailing, spacing: MaskinSpace.s2) {
			VStack(alignment: .trailing, spacing: AttachmentLayout.gap) {
				MessageAttachments(
					attachments: message.attachments, alignment: .trailing, threadWidth: rowWidth,
					transfer: ownTransfer, onRetry: onRetrySend, caption: attachmentCaption)
				if !attachmentsOnly {
					Group {
						if let soleCard {
							LinkedTargetCard(target: soleCard, onApproved: onApprovedDraft, editable: true, chat: agentChat)
						} else if let soleWeb {
							webCard(soleWeb)
						} else if hasOwnSurface(placingCards: placingCards) {
							VStack(alignment: .trailing, spacing: MaskinSpace.s1) {
								if message.isEmojiOnly {
									Text(message.content).maskinSymbol(emojiSize)
								} else {
									MarkdownContent(message.content, style: .chat, hardBreaks: true)
								}
							}
							.environment(\.markdownHugsContent, true)
						} else {
							VStack(alignment: .leading, spacing: MaskinSpace.s3) {
								if let quote { QuoteBlock(author: quote.author, text: quote.text, onInverse: true, onTap: onQuoteTap) }
								if !bodyText.isEmpty {
									if let layout {
										// The card sits nested in the same ink bubble as the words around it.
										linkedBody(layout.parts)
										if message.editedAt != nil { EditedMark() }
									} else if let webParts {
										webBody(webParts)
										if message.editedAt != nil { EditedMark() }
									} else {
										HStack(alignment: .lastTextBaseline, spacing: MaskinSpace.s3) {
											MarkdownContent(chipText(markdownText), style: .chat, hardBreaks: true)
											if message.editedAt != nil { EditedMark() }
										}
									}
								}
							}
							.environment(\.markdownHugsContent, true)
							.environment(\.markdownOnInverse, true)
							.foregroundStyle(MaskinSurface.onInverse)
							.padding(.vertical, BubbleShape.myVertical)
							.padding(.horizontal, BubbleShape.horizontal)
							.background(MaskinSurface.inverse, in: BubbleShape.mine)
							.opacity(message.isPending && !message.isFailed ? 0.75 : 1)
						}
					}
					.frame(maxWidth: rowWidth > 0 ? rowWidth * BubbleShape.myMaxWidthFraction : nil, alignment: .trailing)
				}
			}
			.frame(maxWidth: .infinity, alignment: .trailing)
			.messageActionSheet(actions: actions)
			.swipeToReply(onReply)
			if let appended = layout?.appended, !appended.isEmpty {
				let textCard = layout.flatMap { LinkedMessageLayout.textCardTarget(parts: $0.parts, appended: $0.appended) }
				VStack(alignment: .trailing, spacing: MaskinSpace.s3) {
					ForEach(appended) { target in
						LinkedTargetCard(
							target: target, onApproved: onApprovedDraft, editable: target == textCard, chat: agentChat)
					}
				}
				.frame(maxWidth: rowWidth > 0 ? rowWidth * BubbleShape.myMaxWidthFraction : nil, alignment: .trailing)
			}
			ReactionChips(reactions: message.reactions, isOwn: true, onToggle: onToggleReaction)
			if let threadSummary { ThreadPill(summary: threadSummary, isOwn: true, onOpen: onOpenThread) }
			if mentionChips.isEmpty {
				MentionLine(names: untaggedNames, isOwn: true)
			} else {
				MentionStateLine(chips: mentionChips)
			}
			if let sendStatus {
				MessageStatusLine(status: sendStatus, time: message.createdAt, onRetry: onRetrySend)
			}
		}
		.frame(maxWidth: .infinity, alignment: .trailing)
		.environment(\.markdownStandaloneLink, standaloneStyle(placingCards: placingCards))
		.environment(\.markdownInternalLinkInfo, linkInfoWithWeb(cappedLinkInfo(targets)))
		// Which links are objects worth a card: asked once per target, cached by the store.
		.task(id: targets.map(\.key)) {
			guard let linked, !targets.isEmpty else { return }
			await linked.resolveWithRetries(targets)
		}
		// GitHub links: read once per reference from the server (never from GitHub), cached for 60 seconds.
		.task(id: githubLookups(afterObjects: targets).map(\.key)) {
			let links = githubLookups(afterObjects: targets)
			guard let github, !links.isEmpty else { return }
			await github.resolve(links)
		}
	}

	/// The widest a message's words run before they wrap (iPad and Mac); cards and attachments are not capped.
	static let readableTextWidth: CGFloat = 700

	// MARK: Theirs

	private var theirs: some View {
		// Read once per evaluation: finding the links costs a scan of the text.
		let targets = linkedTargets
		// Two or more drafts in one message share batch cards of ten, not a card each.
		let batch = batchDrafts(in: batchTargets)
		let batched = Set(batch.map { LinkedTarget(kind: .object, uuid: $0.objectID).key })
		let layout = linkedLayout(for: targets, excluding: batched)
		let webParts = webCardParts(whenNoLinkedCards: layout == nil, targets: targets)
		// A question posted with an approvable draft that is only Send, Edit or Skip is asked inside the
		// draft's card, not a second one. A question that offers more stays, with the card under it. No
		// single draft holds it when the drafts are on a batch card, so the question keeps its own card.
		let askNote =
			batch.isEmpty && draftCarriesTheYes(targets) ? DraftQuestionNote(questions: message.questions) : nil
		// A question that offers more than Send, Edit or Skip stays, above the card.
		let questionAboveCard = askNote == nil && hasApprovableDraft(targets) && !message.questions.isEmpty
		// The same gap `StreamingReplyBubble` stacks its name and words with, from one constant.
		return VStack(alignment: .leading, spacing: AgentNameLabel.gap) {
			// v3: an agent's words are plain text; its name is shown only where more than one agent can
			// speak. A person's message keeps the avatar header. `AgentRowStyle` decides both.
			if shape.nameLabel {
				AgentNameLabel(
					name: message.actorName, working: working,
					onOpen: runtime != nil ? { runtime?.openAgent(message.actorID) } : nil)
			} else if shape.header {
				MessageHeader(
					name: message.actorName, kind: message.author, seed: message.actorID, time: message.createdAt,
					working: working,
					onOpen: message.author == .agent && runtime != nil ? { runtime?.openAgent(message.actorID) } : nil)
			}
			VStack(alignment: .leading, spacing: AttachmentLayout.gap) {
				MessageAttachments(attachments: message.attachments, threadWidth: rowWidth, caption: attachmentCaption)
				if message.isEmojiOnly {
					Text(message.content).maskinSymbol(emojiSize)
				} else if !attachmentsOnly && !message.isQuestionTwin {
					VStack(alignment: .leading, spacing: MaskinSpace.s3) {
						if let quote { QuoteBlock(author: quote.author, text: quote.text, onTap: onQuoteTap) }
						if message.isErrorReply {
							FailedRunCard(message: message, onTryAgain: actions.onTryAgain)
						} else if !bodyText.isEmpty {
							if let layout {
								linkedBody(layout.parts, askNote: askNote)
							} else if let webParts {
								webBody(webParts)
							} else {
								// Words read in a column no wider than 700 pt, left aligned; cards keep the full width.
								// (A phone is narrower than that, so this changes nothing there.)
								MarkdownContent(chipText(markdownText), style: .chat, hardBreaks: message.author == .human)
									.frame(maxWidth: Self.readableTextWidth, alignment: .leading)
							}
						}
						if let sources = message.answerSources, !message.isErrorReply {
							AnswerSourcesFooter(sources: sources)
						}
						if message.editedAt != nil { EditedMark().foregroundStyle(MaskinColor.ink2) }
					}
					.foregroundStyle(MaskinColor.ink2)
					.padding(.vertical, plainAgent ? 0 : BubbleShape.theirVertical)
					.padding(.horizontal, plainAgent ? 0 : BubbleShape.horizontal)
					.frame(maxWidth: .infinity, alignment: .leading)
					.background {
						if !plainAgent { BubbleShape.agent.fill(MaskinSurface.card) }
					}
				}
			}
			.messageActionSheet(actions: menuActions)
			.swipeToReply(onReply)
			if questionAboveCard { questionCard(askNote: askNote) }
			if let appended = layout?.appended {
				let textCard = layout.flatMap { LinkedMessageLayout.textCardTarget(parts: $0.parts, appended: $0.appended) }
				ForEach(appended) { target in
					LinkedTargetCard(
						target: target, onApproved: onApprovedDraft, onSkipped: onSkippedDraft, skipped: draftSkipped,
						askNote: askNote, agentName: message.actorName, editable: target == textCard, chat: agentChat)
				}
			}
			ForEach(Array(LinkedDraftBatch.chunks(batch).enumerated()), id: \.offset) { _, chunk in
				LinkedDraftBatchCard(drafts: chunk, onApproved: onApprovedDraftBatch)
			}
			ReactionChips(reactions: message.reactions, onToggle: onToggleReaction)
			if let threadSummary { ThreadPill(summary: threadSummary, onOpen: onOpenThread) }
			if !questionAboveCard { questionCard(askNote: askNote) }
			if let access = KeychainAccessRequest(message: message) {
				KeychainAccessCard(
					request: access, agentID: message.actorID, conversationID: message.conversationID,
					messageID: message.serverID, answered: cardOutcome, onReply: onKeychainReply)
			}
			if let intro = AgentIntroView(message: message) {
				if introStepsOpen, let steps = intro.steps, let introID = message.serverID, let onSendStep, let onFillStep {
					IntroStepsView(
						steps: steps, onSend: { step, index in onSendStep(step.prompt, introID, index) },
						onFill: onFillStep)
				}
				if let tools = intro.tools { IntroToolsView(providers: tools) }
			}
			if let connect = IntegrationConnectRequest(message: message) {
				IntegrationConnectCard(request: connect)
			}
			if let access = IntegrationAccessRequest(message: message) {
				IntegrationAccessCard(
					request: access, agentID: message.actorID, agentName: message.actorName, messageID: message.serverID,
					answered: cardOutcome, onReply: onKeychainReply)
			}
			if let computer = ComputerRequest(message: message) {
				ComputerRequestCard(
					request: computer, agentID: message.actorID, agentName: message.actorName,
					conversationID: message.conversationID, messageID: message.serverID, answered: cardOutcome, onReply: onKeychainReply)
			}
			if let credential = KeychainCredentialRequest(message: message) {
				KeychainRequestCard(
					request: credential, messageCreatedAt: message.createdAt,
					agents: agentsAsking(message), onReply: onKeychainReply)
			}
			if let server = McpServerRequest(message: message) {
				McpServerRequestCard(
					request: server, agentID: message.actorID, agentName: message.actorName, messageCreatedAt: message.createdAt,
					messageID: message.serverID,
					answered: cardOutcome, onReply: onKeychainReply)
			}
			footer
			MentionLine(names: untaggedNames, isOwn: false)
			// An agent's time: quiet, under the last message of its run, in the clock style the other
			// rows use. Below the words so a streaming reply landing never moves the text. VoiceOver
			// already hears it in the row's label, so it is hidden here.
			if shape.time, let time = message.createdAt {
				RelativeTime(time, style: .clock)
					.font(MaskinTypeface.sans(MaskinFontSize.t12, relativeTo: .caption)).foregroundStyle(MaskinColor.ink5)
					.accessibilityHidden(true)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.environment(\.markdownStandaloneLink, standaloneStyle(placingCards: layout != nil))
		.environment(\.markdownInternalLinkInfo, linkInfoWithWeb(cappedLinkInfo(targets)))
		// Which links are objects, drafts or pages worth a card: asked once per target, cached by the store.
		.task(id: targets.map(\.key)) {
			guard let linked, !targets.isEmpty else { return }
			await linked.resolveWithRetries(targets)
		}
		// GitHub links: read once per reference from the server (never from GitHub), cached for 60 seconds.
		.task(id: githubLookups(afterObjects: targets).map(\.key)) {
			let links = githubLookups(afterObjects: targets)
			guard let github, !links.isEmpty else { return }
			await github.resolve(links)
		}
		// Every object the message links, so drafts past the tenth reach their batch card too.
		.task(id: batchTargets.map(\.key)) {
			guard let linked, batchTargets.count >= 2 else { return }
			await linked.resolveWithRetries(batchTargets)
		}
	}

	/// The question's option rows, drawn unless the draft card carries the decision.
	@ViewBuilder
	private func questionCard(askNote: DraftQuestionNote?) -> some View {
		if !message.questions.isEmpty && askNote == nil && !questionOnCard {
			QuestionOptionsView(
				questions: message.questions, answers: questionAnswers, note: questionNote, status: questionStatus,
				onSubmit: onAnswer,
				// A helper's question closes through its own session, as its answer does.
				onDismiss: onDismissQuestion)
		}
	}

	/// An open question posted with a draft that can still be sent.
	private func hasApprovableDraft(_ targets: [LinkedTarget]) -> Bool {
		guard questionAnswers == nil, !message.isHelperQuestion, let linked else { return false }
		return linked.hasApprovableDraft(in: targets)
	}

	/// One decision, one card: an open question posted with a draft that can still be sent, whose
	/// options are only Send, Edit or Skip, asks what the card's buttons answer, so the draft card is
	/// the only one drawn. A question that offers more (which of two recipients) is kept. A helper's
	/// question is always drawn: it is answered by a pick and nothing else.
	private func draftCarriesTheYes(_ targets: [LinkedTarget]) -> Bool {
		guard hasApprovableDraft(targets) else { return false }
		// A question that offers more than Send, Edit or Skip is kept.
		return DraftQuestionRule.isOnlyApproval(message.questions)
	}

	/// The chat's agents, with the one that asked always among them.
	private func agentsAsking(_ message: ChatMessage) -> [ChatParticipant] {
		if chatAgents.contains(where: { $0.id == message.actorID }) { return chatAgents }
		return [ChatParticipant(id: message.actorID, name: message.actorName, kind: .agent)] + chatAgents
	}

	/// Versions pager and local feedback under an agent bubble.
	@ViewBuilder
	private var footer: some View {
		if messageOverride.hasVersions || messageOverride.feedback != nil {
			HStack(spacing: MaskinSpace.s5) {
				if messageOverride.hasVersions {
					VersionPager(
						index: messageOverride.versionIndex, count: messageOverride.versions.count, locked: versionsLocked,
						onStep: onSelectVersion)
				}
				if let feedback = messageOverride.feedback {
					Label(
						feedback == .good ? L10n.tr("Good answer") : L10n.tr("Not right"),
						systemImage: feedback == .good ? "hand.thumbsup.fill" : "hand.thumbsdown.fill")
						.maskinText(.caption)
						.foregroundStyle(MaskinColor.ink5)
				}
			}
		}
	}
}

extension View {
	/// Sets an accessibility label only when there is one; otherwise the view reads as it did.
	@ViewBuilder
	func accessibilityLabelIf(_ label: String?) -> some View {
		if let label { accessibilityLabel(label) } else { self }
	}
}

enum Clipboard {
	static func copy(_ string: String) {
		#if canImport(UIKit)
		UIPasteboard.general.string = string
		#elseif canImport(AppKit)
		NSPasteboard.general.clearContents()
		NSPasteboard.general.setString(string, forType: .string)
		#endif
	}
}

/// "Relay is working on it" with the equaliser bars (never dots: dots mean typing), and the
/// session's one-line activity under it. Used while an agent runs without a step trace.
struct WorkingIndicator: View {
	let agent: ChatParticipant
	var activity: String?

	var body: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s4) {
			ActorAvatar(name: agent.name, kind: .agent, size: MaskinSpace.s12, seed: agent.id, working: true)
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				HStack(spacing: MaskinSpace.s4) {
					Text(agent.name).maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.ink)
					EqualiserBars()
					Text("is working on it").maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
				}
				if let activity, !activity.isEmpty {
					Text(activity).maskinText(.caption).foregroundStyle(MaskinColor.ink5).lineLimit(2)
				}
			}
			Spacer(minLength: 0)
		}
		.accessibilityElement(children: .combine)
		.accessibilityLabel("\(agent.name) is working on it")
	}
}

/// An agent that paused (or whose run was suspended): offer to continue it.
struct ResumeBanner: View {
	let agent: ChatParticipant
	let onResume: () -> Void

	var body: some View {
		HStack(spacing: MaskinSpace.s6) {
			Image(systemName: "pause.circle.fill").foregroundStyle(MaskinColor.ink4).accessibilityHidden(true)
			Text("\(agent.name) is paused").maskinText(.subhead).foregroundStyle(MaskinColor.ink2)
			Spacer(minLength: 0)
			Button(action: onResume) {
				Text("Resume").maskinText(.subhead).fontWeight(.semibold)
					.foregroundStyle(MaskinSurface.onInverse)
					.padding(.horizontal, MaskinSpace.s8)
					.frame(minHeight: MaskinSpace.touchMin - MaskinSpace.s3)
					.background(MaskinSurface.inverse, in: Capsule())
			}
			.buttonStyle(.maskinPressed(.shrink))
			.accessibilityLabel("Resume \(agent.name)")
		}
		.padding(.horizontal, MaskinSpace.s8)
		.padding(.vertical, MaskinSpace.s4)
		.background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
		.overlay(
			RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous)
				.strokeBorder(MaskinSurface.line, lineWidth: 1))
		.accessibilityElement(children: .contain)
	}
}

extension View {
	/// The shape the long-press menu lifts (iOS); elsewhere the view as it is.
	func contextPreview<S: Shape>(_ shape: S) -> some View {
		#if os(iOS)
		contentShape(.contextMenuPreview, shape)
		#else
		self
		#endif
	}
}

/// The agent is composing a reply (before any activity shows): its name above three pulsing 7pt dots
/// in an agent-shaped bubble. Dots always mean composing; work gets equalizer bars (`WorkingBars`).
struct TypingBubble: View {
	let agent: ChatParticipant
	@Environment(\.accessibilityReduceMotion) private var reduceMotion

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			HStack(spacing: MaskinSpace.s3) {
				ActorAvatar(name: agent.name, kind: .agent, size: MaskinSpace.s12, seed: agent.id)
					.accessibilityHidden(true)
				Text(agent.name).maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.ink)
			}
			dots
				.padding(.horizontal, MaskinSpace.s10 - MaskinSpace.s1)
				.padding(.vertical, MaskinSpace.s9)
				.background(
					MaskinSurface.card,
					in: UnevenRoundedRectangle(
						topLeadingRadius: MaskinSpace.s3, bottomLeadingRadius: MaskinRadius.tile,
						bottomTrailingRadius: MaskinRadius.tile, topTrailingRadius: MaskinRadius.tile,
						style: .continuous))
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("\(agent.name) is typing")
	}

	/// Three 7pt dots, pulsing over 1s and staggered by 0.2s.
	private var dots: some View {
		HStack(spacing: MaskinSpace.s2) {
			ForEach(0..<3, id: \.self) { i in
				Circle().fill(MaskinColor.ink5).frame(width: MaskinSpace.s3 + MaskinSpace.s1 / 2, height: MaskinSpace.s3 + MaskinSpace.s1 / 2)
					.phaseAnimator([0.3, 1.0], trigger: reduceMotion) { view, phase in
						view.opacity(reduceMotion ? 0.7 : phase)
					} animation: { _ in
						.easeInOut(duration: 0.5).delay(Double(i) * 0.2)
					}
			}
		}
	}
}

/// Three small equalizer bars in signal green: "working on a task" (live activity, Flows rows,
/// handoff cards). Still under Reduce Motion.
struct WorkingBars: View {
	var body: some View {
		VoiceWaveform(bars: 3, height: MaskinSpace.s8, barWidth: MaskinSpace.s1, tint: MaskinColor.sig)
			.fixedSize()
	}
}
