import Foundation
import Observation

/// A person or agent picked with `@`. The message carries only the id (`metadata.mentions`); the
/// name is for the composer chip and the bubble.
public struct ChatMention: Equatable, Hashable, Identifiable, Sendable {
	public var id: String
	public var name: String
	public var kind: ChatParticipant.Kind

	public init(id: String, name: String, kind: ChatParticipant.Kind) {
		self.id = id
		self.name = name
		self.kind = kind
	}
}

/// An attachment on its way into a message: uploading, uploaded (carries the file reference the
/// message will cite) or failed (can be retried or removed).
public struct ChatAttachmentDraft: Identifiable, Equatable, Sendable {
	public enum State: Equatable, Sendable {
		case uploading
		case uploaded(ChatAttachmentRef)
		case failed(String)
	}

	public var id: String
	public var name: String
	public var mimeType: String
	public var state: State
	/// The share of the file's bytes sent while `state` is `.uploading`, 0 to 1. Zero means nothing has gone out yet.
	public var progress: Double = 0

	/// Whole percent sent, for the chip's label.
	public var percent: Int { Int((min(max(progress, 0), 1) * 100).rounded()) }
	/// "Preparing…" until bytes move (the file is still being read or the upload set up), then "42%".
	public var uploadLabel: String { progress > 0 ? "\(percent)%" : L10n.tr("Preparing…") }

	public var ref: ChatAttachmentRef? {
		if case .uploaded(let ref) = state { return ref }
		return nil
	}
	public var isImage: Bool { mimeType.hasPrefix("image/") }
}

/// A file ready to upload: bytes already loaded (photos, downsampled, and files the JSON route
/// takes), or a file on disk for one too big to hold in memory.
public struct PreparedChatFile: Sendable {
	public var name: String
	public var mimeType: String
	/// The bytes; empty for a file-backed one.
	public var data: Data
	/// Where a large file sits. We own it: the composer removes it once the upload is over.
	public var fileURL: URL?
	public var sizeBytes: Int

	public init(name: String, mimeType: String, data: Data) {
		self.name = name
		self.mimeType = mimeType
		self.data = data
		self.fileURL = nil
		self.sizeBytes = data.count
	}

	public init(name: String, mimeType: String, fileURL: URL, sizeBytes: Int) {
		self.name = name
		self.mimeType = mimeType
		self.data = Data()
		self.fileURL = fileURL
		self.sizeBytes = sizeBytes
	}
}

/// What the user is composing: text, `@` mentions and attachments. UI-free so the rules (limits,
/// "can't send while an upload is running", mention extraction) are tested without a view.
@MainActor
@Observable
public final class ChatComposerModel {
	public var text = "" {
		didSet {
			if hasText != !text.isEmpty { hasText = !text.isEmpty }
			persistDraft()
		}
	}
	/// There is any text. Changes only when the box goes empty or non-empty, so a view that needs
	/// just that (the thread behind the composer) is not redrawn on every keystroke.
	public private(set) var hasText = false
	/// The caret or selection as character offsets, kept by the text field. Nil until the field
	/// reports one, in which case edits act at the end of the text.
	public var selection: Range<Int>?
	/// A selection the text field should adopt after an edit made here (a format, an inserted
	/// emoji). `id` changes on every request so the same range can be asked for twice.
	public private(set) var selectionRequest: SelectionRequest?
	/// Bumped when something outside the field (quoting a message) wants the keyboard up.
	public private(set) var focusRequest = 0
	public private(set) var mentions: [ChatMention] = []
	public private(set) var attachments: [ChatAttachmentDraft] = []
	/// A rule the last action ran into ("That file is over 5 GB."), shown once then cleared.
	public var notice: String?
	/// The message being replied to or edited, shown as a strip inside the bar (7-Chat §1).
	public private(set) var quote: Quote?
	/// Set by a chat host: a message over the cap is sent as a short body plus the full text as a
	/// file (`takeLong`), instead of being blocked. Hosts that send something else (a comment) leave it off.
	public var splitsLongMessages = false
	/// The long message's file is uploading; Send stays off so it cannot go twice.
	public private(set) var isSplitting = false
	/// The link bar (Open, Edit, Remove) is up above the box for the link the selection sits in. A paste over words
	/// opens it; it closes when the selection leaves the link, and a tap into the link's words brings it back.
	public private(set) var linkBarOpen = false
	/// The last address pasted over words, so the screen can announce it once. `id` changes on every paste.
	public private(set) var pastedLink: PastedLink?

	public struct PastedLink: Equatable, Sendable {
		public var id: Int
		public var address: String
	}

	/// "Replying to Forge" / "Editing message" with the quoted text on one line.
	public struct Quote: Equatable, Sendable {
		public enum Kind: Equatable, Sendable { case reply, edit }
		public var kind: Kind
		/// The author's name for a reply; empty for an edit.
		public var name: String
		public var text: String
		/// The server id of the message being edited.
		public var messageID: String?
		/// Server id of the message a reply quotes, sent as `quoted_message_id`.
		public var quotedServerID: Int?

		public var label: String {
			switch kind {
			case .reply: L10n.tr("Replying to {{name}}", ["name": name])
			case .edit: L10n.tr("Editing message")
			}
		}
	}

	public struct SelectionRequest: Equatable, Sendable {
		public var id: Int
		public var range: Range<Int>
	}

	@ObservationIgnored private var selectionRequests = 0
	@ObservationIgnored private var linkPastes = 0
	@ObservationIgnored private var textAtLastLinkSync = ""
	/// The conversation whose draft this composer keeps, once `bind(conversationID:)` ran.
	@ObservationIgnored public private(set) var boundConversationID: String?
	/// What was typed before an edit began, given back when the edit is cancelled.
	@ObservationIgnored private var draftBeforeEdit: String?
	@ObservationIgnored private let uploader: (any ChatFileUploading)?
	@ObservationIgnored public let selfActorID: String
	@ObservationIgnored nonisolated(unsafe) private var jobs: [String: Task<Void, Never>] = [:]
	@ObservationIgnored private var retryLoaders: [String: @Sendable () async throws -> PreparedChatFile] = [:]

	public init(uploader: (any ChatFileUploading)?, selfActorID: String) {
		self.uploader = uploader
		self.selfActorID = selfActorID
	}

	/// Not main-actor-assumed: `deinit` can run on any thread. `jobs` is `nonisolated(unsafe)`.
	deinit { for job in jobs.values { job.cancel() } }

	// MARK: Send

	public var trimmedText: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
	public var isUploading: Bool { attachments.contains { $0.state == .uploading } }
	public var hasFailedAttachment: Bool {
		attachments.contains { if case .failed = $0.state { return true } else { return false } }
	}
	public var isOverLength: Bool { trimmedText.count > ChatLimits.maxMessageLength }

	/// Something is in the bar: text or an attachment. Drives the last slot (send vs mic), not
	/// whether a send can go through (`canSend`).
	public var hasContent: Bool { !trimmedText.isEmpty || !attachments.isEmpty }

	/// Text or an attachment is required (the API accepts an empty message only with an attachment);
	/// every attachment must have settled.
	public var canSend: Bool {
		hasContent && (!isOverLength || sendsAsFile) && !isUploading && !hasFailedAttachment
			&& !isSplitting
	}

	/// The words of a comment, or the attachments' names when there are none. Object comments carry
	/// text (the comment API has no empty body), so a picture sent alone goes with its file name.
	public var commentText: String {
		if !trimmedText.isEmpty { return trimmedText }
		return attachments.map(\.name).joined(separator: ", ")
	}

	/// Over the cap and able to go as a file: a chat host, an uploader, room for one more attachment,
	/// and not an edit (the web blocks an over-long edit too).
	public var sendsAsFile: Bool {
		isOverLength && splitsLongMessages && uploader != nil && quote?.kind != .edit
			&& attachments.count < ChatLimits.maxAttachments
	}

	/// Why Send is off, for an accessibility hint.
	public var sendBlocker: String? {
		if isSplitting { return L10n.tr("Uploading the full message") }
		if isUploading { return L10n.tr("Waiting for attachments to upload") }
		if hasFailedAttachment { return L10n.tr("Remove or retry the attachment that failed") }
		if isOverLength && !sendsAsFile { return L10n.tr("Message is too long") }
		return nil
	}

	/// A plain line under the bar while the text is over the cap, so Send is never off or on
	/// without a visible reason.
	public var lengthNotice: String? {
		guard isOverLength else { return nil }
		let limit = UIFormat.number(ChatLimits.maxMessageLength)
		if sendsAsFile {
			return L10n.tr("Over {{limit}} characters. The full message will be attached as a file.", ["limit": limit])
		}
		if quote?.kind == .edit {
			return L10n.tr("An edited message can be at most {{limit}} characters.", ["limit": limit])
		}
		if splitsLongMessages, uploader != nil {
			return L10n.tr(
				"Remove an attachment to send this as a file, or keep it under {{limit}} characters.", ["limit": limit])
		}
		return L10n.tr("A message can be at most {{limit}} characters.", ["limit": limit])
	}

	/// The message to send, and the composer cleared. Nil when `canSend` is false.
	public func take() -> (text: String, metadata: ChatSendMetadata?)? {
		guard canSend, !isOverLength, quote?.kind != .edit else { return nil }
		let metadata = ChatSendMetadata(
			attachments: attachments.compactMap(\.ref),
			mentions: Array(
				mentions.map(\.id).filter { $0 != selfActorID }.prefix(ChatSendMetadata.maxMentions)),
			quotedMessageId: quote?.kind == .reply ? quote?.quotedServerID : nil)
		// A reply carries its quote in the message text, the form the web renders as a block quote.
		let quoted = quote.flatMap { $0.kind == .reply ? ChatQuote.make(author: $0.name, content: $0.text) : nil } ?? ""
		let result = (quoted + EmojiShortcodes.expand(trimmedText), metadata.isEmpty ? nil : metadata)
		clear()
		return result
	}

	/// Everything in the bar, kept so an undone send can put it back.
	public struct Snapshot: Sendable {
		var text: String
		var mentions: [ChatMention]
		var attachments: [ChatAttachmentDraft]
		var quote: Quote?
	}

	public func snapshot() -> Snapshot {
		Snapshot(text: text, mentions: mentions, attachments: attachments.filter { $0.ref != nil }, quote: quote)
	}

	/// Puts a snapshot back after an undone send. Anything typed since stays, after the restored text.
	public func restore(_ snapshot: Snapshot) {
		let typed = trimmedText
		if quote == nil { quote = snapshot.quote }
		text = typed.isEmpty ? snapshot.text : snapshot.text + "\n" + typed
		for mention in snapshot.mentions { addMention(mention) }
		for attachment in snapshot.attachments
		where !attachments.contains(where: { $0.id == attachment.id }) && attachments.count < ChatLimits.maxAttachments
		{
			attachments.append(attachment)
		}
		selection = nil
		requestFocus()
	}

	/// `take()` for a message that fits, `takeLong()` for one that goes as a file.
	public func takeForSend() async -> (text: String, metadata: ChatSendMetadata?)? {
		isOverLength ? await takeLong() : take()
	}

	/// Like `take()` for text over the cap: uploads the full text as a .txt file and returns a short
	/// body that points at it, with the file joined to the other attachments. The composer is cleared
	/// only once the upload worked; if it fails or the text changed meanwhile, nothing is lost.
	public func takeLong() async -> (text: String, metadata: ChatSendMetadata?)? {
		guard sendsAsFile, canSend, let uploader else { return nil }
		let full = EmojiShortcodes.expand(trimmedText)
		let snapshot = text
		// Shortcodes shrink the text, so it may fit after all: then there is no file.
		let split = LongMessageSplit.make(full)
		var fileRef: ChatAttachmentRef?
		if let split {
			guard let data = split.fileText.data(using: .utf8), data.count <= ChatLimits.maxTextFileBytes else {
				notice = L10n.tr("This message is too large to send as a file (over 10 MB).")
				return nil
			}
			isSplitting = true
			defer { isSplitting = false }
			do {
				var uploaded = try await uploader.upload(name: split.fileName, mimeType: "text/plain", data: data)
				uploaded.name = uploaded.name ?? split.fileName
				uploaded.mimeType = uploaded.mimeType ?? "text/plain"
				uploaded.sizeBytes = uploaded.sizeBytes ?? data.count
				fileRef = uploaded
			} catch {
				notice = L10n.tr("Couldn't attach the full message. {{reason}}", ["reason": Self.reason(error)])
				return nil
			}
			guard text == snapshot else {
				notice = L10n.tr("The message changed while it was uploading. Send it again.")
				return nil
			}
		}
		let metadata = ChatSendMetadata(
			attachments: attachments.compactMap(\.ref) + [fileRef].compactMap { $0 },
			mentions: Array(
				mentions.map(\.id).filter { $0 != selfActorID }.prefix(ChatSendMetadata.maxMentions)),
			quotedMessageId: quote?.kind == .reply ? quote?.quotedServerID : nil)
		let quoted = quote.flatMap { $0.kind == .reply ? ChatQuote.make(author: $0.name, content: $0.text) : nil } ?? ""
		clear()
		return (quoted + (split?.body ?? full), metadata.isEmpty ? nil : metadata)
	}

	/// The edit to save, and the composer cleared. Nil unless an edit is open and has text.
	public func takeEdit() -> (messageID: String, text: String)? {
		guard let quote, quote.kind == .edit, let id = quote.messageID, !trimmedText.isEmpty,
			!isOverLength
		else { return nil }
		let result = (id, trimmedText)
		clear()
		return result
	}

	public func clear() {
		quote = nil
		text = ""
		selection = nil
		selectionRequest = nil
		linkBarOpen = false
		draftBeforeEdit = nil
		mentions = []
		attachments = []
		for job in jobs.values { job.cancel() }
		jobs = [:]
		retryLoaders = [:]
	}

	// MARK: Editing

	private var caret: Range<Int> { selection ?? text.count..<text.count }

	func setText(_ new: String, selecting range: Range<Int>) {
		text = new
		selection = range
		selectionRequests += 1
		selectionRequest = SelectionRequest(id: selectionRequests, range: range)
	}

	/// Bold, a list, a code block, and so on, applied to the selection (or the caret).
	public func applyFormat(_ format: MarkdownFormat) {
		let edit = MarkdownFormatting.apply(format, to: text, selection: caret)
		setText(edit.text, selecting: edit.selection)
	}

	// MARK: Links

	/// The link whose words hold the selection (or the caret), if any.
	public var linkUnderSelection: MarkdownFormatting.Link? {
		guard let selection else { return nil }
		return MarkdownFormatting.link(in: text, selection: selection)
	}

	/// The link the bar is showing: the one under the selection while the bar is open.
	public var linkBar: MarkdownFormatting.Link? { linkBarOpen ? linkUnderSelection : nil }

	/// Pasting one address over selected words: the words become the link (through the edit the Link button uses),
	/// stay selected, and the link bar opens. Returns false and changes nothing when the clipboard is not one
	/// address, or no words are selected, so the caller pastes as plain text as before. Without a reported
	/// selection (before iOS 18) it never links.
	@discardableResult
	public func pasteLink(_ clipboard: String?) -> Bool {
		guard let address = LinkAddress.pasted(clipboard), let range = selection, range.lowerBound < range.upperBound,
			let edit = MarkdownFormatting.linkSelection(text, selection: range, address: address)
		else { return false }
		setText(edit.text, selecting: edit.selection)
		textAtLastLinkSync = edit.text
		linkBarOpen = true
		linkPastes += 1
		pastedLink = PastedLink(id: linkPastes, address: address)
		return true
	}

	/// The link bar's Apply: points the link at `raw`. False, and nothing changes, when it is not an address.
	@discardableResult
	public func setLinkAddress(_ raw: String) -> Bool {
		guard let address = LinkAddress.normalized(raw), let link = linkUnderSelection else { return false }
		let edit = MarkdownFormatting.setAddress(text, of: link, to: address)
		setText(edit.text, selecting: edit.selection)
		textAtLastLinkSync = edit.text
		return true
	}

	/// The link bar's Remove: the words stay, the link goes.
	public func removeLinkUnderSelection() {
		guard let link = linkUnderSelection else { return }
		let edit = MarkdownFormatting.removeLink(text, link)
		setText(edit.text, selecting: edit.selection)
		textAtLastLinkSync = edit.text
		linkBarOpen = false
	}

	public func closeLinkBar() { linkBarOpen = false }

	/// Told by the field whenever the selection moved. The bar closes when the selection left the link, and opens
	/// when the caret was put into a link's words without anything being typed (a tap on the link).
	public func selectionMoved() {
		let typed = text != textAtLastLinkSync
		textAtLastLinkSync = text
		guard let range = selection, linkUnderSelection != nil else {
			linkBarOpen = false
			return
		}
		if !linkBarOpen, !typed, range.isEmpty { linkBarOpen = true }
	}

	/// Put `string` at the caret, replacing any selection, and leave the caret after it.
	public func insert(_ string: String) {
		var chars = Array(text)
		let range = caret
		let lower = min(range.lowerBound, chars.count)
		let upper = min(range.upperBound, chars.count)
		chars.replaceSubrange(lower..<upper, with: Array(string))
		let end = lower + string.count
		setText(String(chars), selecting: end..<end)
	}

	/// Put a trigger (`@` for a person, `/` for an item) at the caret, with a space before it unless the
	/// text is empty or already ends in whitespace, so the trigger starts a word and opens its picker.
	public func insertTrigger(_ trigger: String) {
		let needsSpace = !(text.isEmpty || text.last?.isWhitespace == true)
		insert(needsSpace ? " \(trigger)" : trigger)
	}

	/// Complete the `:query` being typed with the chosen emoji.
	public func pickEmoji(_ emoji: String) {
		guard let trigger = EmojiTrigger.find(in: text) else {
			insert(emoji)
			return
		}
		var new = text
		new.replaceSubrange(trigger.range, with: emoji)
		let end = new.count
		setText(new, selecting: end..<end)
	}

	// MARK: Reply, edit and drafts

	/// Reply to a message: a strip above the field names whom, and the quote joins the message on send.
	/// Replying replaces an edit in progress (and gives its draft back).
	/// Puts an intro step's prompt in the box and asks for focus, so the person can finish it.
	public func fill(_ prompt: String) {
		text = prompt
		focusRequest += 1
	}

	/// A tapped starter prompt: an empty box takes it, a box with text keeps that and gets the prompt
	/// after it, and the field takes focus. A tap never erases what the person typed (unlike `fill`,
	/// which an intro's fill step uses to replace the box).
	public func addStarter(_ prompt: String) {
		text = StarterPrompts.inserting(prompt, into: text)
		focusRequest += 1
	}

	/// Asks the field to take focus, so the keyboard stays up after something else was picked.
	public func requestFocus() { focusRequest += 1 }

	public func beginReply(author: String, content: String, serverID: Int? = nil) {
		let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !trimmed.isEmpty else { return }
		if quote?.kind == .edit { cancelQuote() }
		quote = Quote(kind: .reply, name: author, text: trimmed, messageID: nil, quotedServerID: serverID)
		focusRequest += 1
	}

	/// The same as `beginReply`, under the name the object and flow threads call.
	public func reply(to name: String, text: String, serverID: Int? = nil) {
		beginReply(author: name, content: text, serverID: serverID)
	}

	/// The same as `beginReply`, under the name the chat thread used before.
	public func quote(author: String, content: String, serverID: Int? = nil) {
		beginReply(author: author, content: content, serverID: serverID)
	}

	/// The reply in progress, if any.
	public var replyTo: (name: String, text: String)? {
		guard let quote, quote.kind == .reply else { return nil }
		return (quote.name, quote.text)
	}

	/// The edit in progress, if any.
	public var editing: (messageID: String, originalText: String)? {
		guard let quote, quote.kind == .edit, let id = quote.messageID else { return nil }
		return (id, quote.text)
	}

	/// Edit your latest message: its words go into the field under an "Editing message" strip.
	/// Whatever was being typed is kept and comes back if the edit is cancelled.
	public func beginEdit(messageID: String, text original: String) {
		if quote?.kind != .edit { draftBeforeEdit = text }
		quote = Quote(kind: .edit, name: "", text: original, messageID: messageID)
		let end = original.count
		setText(original, selecting: end..<end)
		focusRequest += 1
	}

	public func beginEdit(messageID: String, originalText: String) {
		beginEdit(messageID: messageID, text: originalText)
	}

	/// Close the reply or edit strip. Cancelling an edit restores the text typed before it started.
	public func cancelQuote() {
		guard let current = quote else { return }
		quote = nil
		if current.kind == .edit {
			text = draftBeforeEdit ?? ""
			draftBeforeEdit = nil
			let end = text.count
			setText(text, selecting: end..<end)
		}
	}

	public func clearQuote() { cancelQuote() }

	/// Keep this composer's text as the conversation's draft: restored now, saved on every change.
	/// Text already in the field wins over a stored draft, so a quoted message is not lost.
	public func bind(conversationID: String) {
		boundConversationID = conversationID
		if trimmedText.isEmpty, let saved = ChatDraftStore.draft(for: conversationID) {
			text = saved
		} else {
			persistDraft()
		}
	}

	private func persistDraft() {
		guard let boundConversationID, quote?.kind != .edit else { return }
		ChatDraftStore.set(text, for: boundConversationID)
	}

	// MARK: Mentions

	public func addMention(_ mention: ChatMention) {
		guard mention.id != selfActorID, !mentions.contains(where: { $0.id == mention.id }),
			mentions.count < ChatSendMetadata.maxMentions
		else { return }
		mentions.append(mention)
	}

	public func removeMention(_ id: String) { mentions.removeAll { $0.id == id } }

	/// Commit a picked mention: the `@query` leaves the text (the mention rides as metadata, shown
	/// as a chip, exactly like the web composer) and the actor joins `mentions`.
	public func pick(_ mention: ChatMention) {
		if let trigger = MentionTrigger.find(in: text) {
			text.replaceSubrange(trigger.range, with: "")
			if text.last.map({ !$0.isWhitespace }) == true { text += " " }
		}
		addMention(mention)
	}

	// MARK: Attachments

	/// Add a file. `prepare` runs off the main actor (loading and downsampling a photo can be
	/// slow and large) and the chip shows at once in its uploading state.
	@discardableResult
	public func attach(
		name: String, mimeType: String, prepare: @escaping @Sendable () async throws -> PreparedChatFile
	) -> String? {
		guard attachments.count < ChatLimits.maxAttachments else {
			notice = L10n.tr("You can attach up to {{count}} files.", ["count": String(ChatLimits.maxAttachments)])
			return nil
		}
		let id = UUID().uuidString
		attachments.append(ChatAttachmentDraft(id: id, name: name, mimeType: mimeType, state: .uploading))
		retryLoaders[id] = prepare
		start(id, prepare: prepare)
		return id
	}

	public func retryAttachment(_ id: String) {
		guard let index = attachments.firstIndex(where: { $0.id == id }),
			case .failed = attachments[index].state, let prepare = retryLoaders[id]
		else { return }
		attachments[index].state = .uploading
		attachments[index].progress = 0
		start(id, prepare: prepare)
	}

	public func removeAttachment(_ id: String) {
		jobs[id]?.cancel()
		jobs[id] = nil
		retryLoaders[id] = nil
		attachments.removeAll { $0.id == id }
	}

	private func start(_ id: String, prepare: @escaping @Sendable () async throws -> PreparedChatFile) {
		guard let uploader else {
			finish(id, .failed(L10n.tr("Attachments aren't available right now.")))
			return
		}
		let report: ChatUploadProgress = { [weak self] fraction in
			Task { @MainActor in self?.setProgress(id, fraction) }
		}
		jobs[id] = Task { [weak self] in
			do {
				let file = try await prepare()
				self?.adopt(id, file)
				// A file on disk is ours to remove once this attempt is over; a retry prepares it again.
				defer { if let url = file.fileURL { try? FileManager.default.removeItem(at: url) } }
				guard file.sizeBytes <= ChatLimits.maxFileBytes else {
					self?.finish(id, .failed(L10n.tr("Over the 5 GB limit.")))
					return
				}
				let ref: ChatAttachmentRef
				if let url = file.fileURL {
					ref = try await uploader.upload(
						name: file.name, mimeType: file.mimeType, fileURL: url, sizeBytes: file.sizeBytes,
						progress: report)
				} else {
					ref = try await uploader.upload(
						name: file.name, mimeType: file.mimeType, data: file.data, progress: report)
				}
				try Task.checkCancellation()
				var uploaded = ref
				uploaded.name = uploaded.name ?? file.name
				uploaded.mimeType = uploaded.mimeType ?? file.mimeType
				uploaded.sizeBytes = uploaded.sizeBytes ?? file.sizeBytes
				self?.finish(id, .uploaded(uploaded))
			} catch is CancellationError {
				return
			} catch {
				self?.finish(id, .failed(Self.reason(error)))
			}
		}
	}

	/// Progress only moves forward: updates arrive in separate tasks and can land out of order.
	private func setProgress(_ id: String, _ fraction: Double) {
		guard let index = attachments.firstIndex(where: { $0.id == id }), attachments[index].state == .uploading
		else { return }
		attachments[index].progress = max(attachments[index].progress, min(max(fraction, 0), 1))
	}

	/// The chip was named before the file was read. What was actually prepared (a picked item that
	/// turned out to be a video, say) gives it its real name and type.
	private func adopt(_ id: String, _ file: PreparedChatFile) {
		guard let index = attachments.firstIndex(where: { $0.id == id }) else { return }
		attachments[index].name = file.name
		attachments[index].mimeType = file.mimeType
	}

	private func finish(_ id: String, _ state: ChatAttachmentDraft.State) {
		guard let index = attachments.firstIndex(where: { $0.id == id }) else { return }
		attachments[index].state = state
		jobs[id] = nil
		// The chip truncates its reason to a few letters; the notice under the bar shows all of it.
		if case .failed(let reason) = state { notice = "\(attachments[index].name): \(reason)" }
	}

	private static func reason(_ error: any Error) -> String {
		if let chats = error as? ChatsError { return chats.message }
		if error is URLError { return L10n.tr("No connection. Retry when you're online.") }
		if let prep = error as? ChatAttachmentError { return prep.message }
		return L10n.tr("Couldn't upload this file.")
	}
}

public struct ChatAttachmentError: Error, Equatable, Sendable {
	public var message: String
	public init(_ message: String) { self.message = message }
}

/// Finds an in-progress `@name` at the end of the text: an `@` at the start or after whitespace,
/// followed by non-space characters up to the end. (Typing happens at the end; moving the caret
/// to edit the middle simply closes the picker.)
public enum MentionTrigger {
	public struct Match: Equatable {
		public var range: Range<String.Index>
		public var query: String
	}

	public static func find(in text: String) -> Match? {
		guard let at = text.lastIndex(of: "@") else { return nil }
		if at > text.startIndex, !text[text.index(before: at)].isWhitespace { return nil }
		let query = text[text.index(after: at)...]
		if query.contains(where: \.isWhitespace) { return nil }
		return Match(range: at..<text.endIndex, query: String(query))
	}

	/// Candidates for the picker: people in this conversation first, then the rest of the
	/// workspace; matched case-insensitively on the name. Never the signed-in actor, never system
	/// actors.
	public static func candidates(
		query: String, participants: [ChatParticipant], workspace: [ChatActor], selfID: String,
		excluding picked: Set<String>
	) -> [ChatParticipant] {
		func ok(_ p: ChatParticipant) -> Bool {
			p.id != selfID && !picked.contains(p.id)
				&& (query.isEmpty || p.name.localizedCaseInsensitiveContains(query))
		}
		let inChat = participants.filter(ok)
		let seen = Set(inChat.map(\.id))
		let others = workspace.filter { !$0.isSystem && !seen.contains($0.id) }.map(\.participant).filter(ok)
		return inChat + others.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
	}
}

/// Merges live dictation into the draft: the text typed before the mic opened, then the
/// recogniser's running transcript.
public enum DictationText {
	public static func merge(base: String, transcript: String) -> String {
		let spoken = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !spoken.isEmpty else { return base }
		guard !base.isEmpty else { return spoken }
		return base.last?.isWhitespace == true ? base + spoken : base + " " + spoken
	}
}

/// What the composer's last slot shows: one button, never two. Nothing to send → mic; text or an
/// attachment → send; an agent working while the field is empty → stop.
public enum ComposerLastSlot: Equatable, Sendable {
	case mic, send, stop, none

	/// - Parameters:
	///   - hasContent: text or an attachment is in the bar.
	///   - busy: an agent is typing, streaming or working, and `onStop` exists.
	///   - showsMic: the host offers dictation.
	///   - showsSend: false for a field whose sheet commits (Hold reason).
	public static func resolve(hasContent: Bool, busy: Bool, showsMic: Bool, showsSend: Bool) -> ComposerLastSlot {
		if hasContent { return showsSend ? .send : .none }
		if busy { return .stop }
		return showsMic ? .mic : .none
	}
}

/// The black Live disc beside dictation (spec 28 Dec 2026). It shows only where the host asked for a disc, a
/// call can start, and the bar is at rest: typing turns the slot into Send and a working agent into Stop, and
/// both replace the disc. Where the host did not ask for it, Live is the + menu's "Live conversation" row.
public enum ComposerLiveDisc {
	public static func isShown(asDisc: Bool, offersLive: Bool, hasContent: Bool, busy: Bool) -> Bool {
		asDisc && offersLive && !hasContent && !busy
	}
}
