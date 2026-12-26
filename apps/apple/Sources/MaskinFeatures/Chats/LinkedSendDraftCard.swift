import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The question an agent posted with a draft: the card asks it in place of a second question card.
struct DraftQuestionNote: Equatable {
	var question: String
	/// Why the agent suggests the answer, from its recommended option.
	var reason: String?

	/// The first question of the message, with the reason of the option the agent recommends.
	init?(questions: [ChatQuestionItem]) {
		guard let first = questions.first else { return nil }
		question = first.question
		let reason = first.options.first(where: \.recommended)?.detail?.trimmingCharacters(in: .whitespacesAndNewlines)
		self.reason = reason?.isEmpty == false ? reason : nil
	}
}

/// A draft an agent wants sent, as one card in the conversation. It asks once ("Send this email to Dana?"), says the rule in one sentence, shows a
/// frame with where it goes and a short cut of the text as it will be sent (plain text for every
/// channel), then Copy, Don't send, Edit and one Send button that names the action. Edit changes the
/// text in place; the change is held until Send, which saves and approves it together (the preview's
/// hash binds the approval to that text). Once it is sent or declined the open card is replaced by one
/// folded line, and a failed send by an error card.
struct LinkedSendDraftCard: View {
	let object: WorkObject
	let preview: ObjectPreview
	/// Tells the agent after a successful approval: the draft's title and the text that was approved.
	var onApproved: (_ title: String?, _ body: String) -> Void = { _, _ in }
	/// Tells the agent the person declined the draft. Nil where nobody can be told (the Linked
	/// sheet), so the Don't send button is not drawn at all.
	var onSkipped: (() -> Void)?

	@Environment(\.linkedItems) private var store
	private let open = LinkedOpener()
	/// What the reader has typed over the draft; nil while the draft reads as the agent wrote it.
	@State private var edit: DraftEdit?
	@State private var editing = false
	/// Don't send was pressed on this device; the card then folds to the declined line.
	@State private var skipped: Bool
	/// The clock time this phone saw Don't send, or the send finish. The server keeps none the app
	/// reads, so after a reload the folded line has no time rather than an invented one.
	@State private var declinedAt: String?
	@State private var sentAt: String?
	/// The text is cut at two lines until the reader opens it with Show full draft.
	@State private var showAll = false
	@State private var fullHeight: CGFloat = 0
	@State private var cutHeight: CGFloat = 0
	/// The reader has opened the full text (Show full draft, or Edit). Until then a cut draft cannot be
	/// sent from the first tap: the primary reads Read full draft to send.
	@State private var readFull = false
	@AccessibilityFocusState private var replacementFocused: Bool
	/// A person skipped this draft on another device or before a reload (read from the chat).
	private let skippedInChat: Bool
	/// The agent's question posted with this draft, when the card carries the whole decision.
	private let askNote: DraftQuestionNote?
	/// The agent that wrote the draft: the "As" of a Slack message and who to ask for a missing recipient.
	private let agentName: String?

	init(
		object: WorkObject, preview: ObjectPreview, edited: DraftEdit? = nil, skipped: Bool = false,
		skippedInChat: Bool = false, askNote: DraftQuestionNote? = nil, agentName: String? = nil,
		onApproved: @escaping (_ title: String?, _ body: String) -> Void = { _, _ in },
		onSkipped: (() -> Void)? = nil
	) {
		self.object = object
		self.preview = preview
		self.onApproved = onApproved
		self.onSkipped = onSkipped
		self.skippedInChat = skippedInChat
		self.askNote = askNote
		self.agentName = agentName
		_skipped = State(initialValue: skipped)
		_edit = State(initialValue: edited)
	}

	private var title: String {
		let trimmed = object.title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		return trimmed.isEmpty ? L10n.tr("Untitled") : trimmed
	}

	private var channel: DraftCardChannel { DraftCardChannel(preview: preview, agentName: agentName) }
	/// What the card asks, naming the action and the person; a kind with no wording keeps its own title.
	private var question: String { channel.question ?? title }
	private var failureMessage: String? {
		if case .failed(let message)? = phase { return message }
		return nil
	}
	private var phase: DraftApprovalPhase? { store?.phase(of: object.id) }
	private var isApproving: Bool { phase == .approving }
	private var isSkipped: Bool { skipped || skippedInChat }
	private var isOpenDraft: Bool { preview.delivery == nil || preview.delivery == .draft }

	private var isEmail: Bool { preview.kind == "email" }
	/// The network's own limit, for a post. Nil for every other kind.
	private var limit: Int? { preview.postNetwork == nil ? nil : preview.maxLength }
	private var original: DraftEdit { DraftEdit(preview: preview) }
	private var current: DraftEdit { edit ?? original }
	/// A draft not yet approved or sent can be edited (read only while it is being approved).
	private var canEdit: Bool { store != nil && isOpenDraft && !isSkipped && !isApproving }
	private var textCut: Bool { fullHeight > cutHeight + 1 }
	/// A draft longer than the cut has not been read in full yet: Send opens the text and sends nothing.
	private var mustReadFirst: Bool { textCut && !showAll && !readFull && !editing }

	private func keep(_ new: DraftEdit) {
		edit = new == original ? nil : new
		if case .failed? = phase { store?.clearApprovalFailure(object.id) }
	}

	var body: some View {
		LinkedCardChrome {
			if let line = foldedLine {
				folded(line)
			} else if let message = failureMessage {
				errorCard(message)
			} else {
				VStack(alignment: .leading, spacing: 0) {
					head
					Rectangle().fill(MaskinSurface.separator).frame(height: 1)
					content
				}
				.accessibilityElement(children: .contain)
				.accessibilityLabel(question)
			}
		}
		.accessibilityElement(children: .contain)
		// When the open card is replaced by the folded line or the error card, VoiceOver moves to it.
		.onChange(of: foldedLine != nil || failureMessage != nil) { _, replaced in
			if replaced { replacementFocused = true }
		}
		// A draft that was read again (it changed, or it was approved) starts from its new text.
		.onChange(of: preview.contentHash) {
			edit = nil
			editing = false
			readFull = false
		}
	}

	private var head: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s3) {
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				LinkedKindChip(text: preview.label)
				VStack(alignment: .leading, spacing: MaskinSpace.s2) {
					Text(question)
						.maskinText(.subhead).fontWeight(.semibold)
						.foregroundStyle(MaskinColor.ink)
						.multilineTextAlignment(.leading)
						.frame(maxWidth: .infinity, alignment: .leading)
					Text(channel.ruleSentence)
						.maskinText(.caption)
						.foregroundStyle(MaskinColor.ink4)
						.multilineTextAlignment(.leading)
						.fixedSize(horizontal: false, vertical: true)
						.frame(maxWidth: .infinity, alignment: .leading)
				}
			}
			.padding(.vertical, MaskinSpace.s5)
			.accessibilityElement(children: .combine)
			LinkedOpenButton(target: LinkedTarget(kind: .object, uuid: object.id))
				.padding(.top, MaskinSpace.s1)
		}
		.padding(.leading, MaskinSpace.s6)
		.padding(.trailing, MaskinSpace.s3)
	}

	private var content: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s5) {
			if let original = preview.originalMessage {
				OriginalMessageView(label: preview.originalMessageLabel, text: original)
			}
			draftFrame
			if !editing, textCut || showAll { showAllButton }
			if !preview.missing.isEmpty || !preview.warnings.isEmpty {
				ObjectPreviewMetaView(rows: [], missing: preview.missing, warnings: preview.warnings)
			}
			if let askNote { questionNote(askNote) }
			footer
		}
		.padding(.horizontal, MaskinSpace.s6)
		.padding(.vertical, MaskinSpace.s5)
	}

	// MARK: Frame

	/// The channel's header rows, then the text exactly as it will be sent. A social post is drawn as
	/// its network shows it, with its pictures, under the same header rows.
	@ViewBuilder
	private var draftFrame: some View {
		if let network = preview.postNetwork {
			VStack(alignment: .leading, spacing: MaskinSpace.s4) {
				ForEach(channel.rows) { row in frameRow(row) }
				SocialPostCardView(preview: preview, network: network) {
					VStack(alignment: .leading, spacing: MaskinSpace.s3) {
						if editing {
							bodyEditor
						} else {
							// Tap the text of a post to change it right where it stands: the card keeps its
							// post look and the editor is the text itself.
							bodyText
								.contentShape(Rectangle())
								.onTapGesture { if canEdit { startEditing() } }
								.accessibilityAddTraits(canEdit ? .isButton : [])
								.accessibilityHint(canEdit ? L10n.tr("Edits the post text") : "")
						}
					}
				}
				limitRow
			}
		} else {
			textFrame
		}
	}

	private var textFrame: some View {
		VStack(alignment: .leading, spacing: 0) {
			ForEach(channel.rows) { row in
				frameRow(row)
				Rectangle().fill(MaskinSurface.separator).frame(height: 1)
			}
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				if editing { bodyEditor } else { bodyText }
				if let line = channel.attribution(workspaceName: store?.currentWorkspaceName), !editing {
					Text(line)
						.font(MaskinTypeface.sans(MaskinFontSize.t13))
						.foregroundStyle(MaskinColor.ink4)
				}
			}
			.padding(MaskinSpace.s5)
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.input, style: .continuous))
		.overlay(
			RoundedRectangle(cornerRadius: MaskinRadius.input, style: .continuous)
				.strokeBorder(editing ? MaskinColor.ink3 : MaskinSurface.line, lineWidth: editing ? 2 : 1)
		)
		.clipShape(RoundedRectangle(cornerRadius: MaskinRadius.input, style: .continuous))
	}

	/// How much of the network's limit the text uses, as it is typed. Over it, Send is off.
	@ViewBuilder
	private var limitRow: some View {
		if let limit {
			let used = current.body.utf16.count
			Text("\(used) / \(limit)")
				.monospacedDigit().maskinText(.caption)
				.foregroundStyle(used > limit ? MaskinColor.danger : MaskinColor.ink4)
				.frame(maxWidth: .infinity, alignment: .trailing)
				.accessibilityLabel(
					used > limit
						? L10n.tr(
							"{{over}} characters over the limit of {{limit}}",
							["over": String(used - limit), "limit": String(limit)])
						: L10n.tr("{{used}} of {{limit}} characters", ["used": String(used), "limit": String(limit)]))
		}
	}

	/// Opens the text for typing. Editing shows the whole text, so a cut post is read by editing it.
	private func startEditing() {
		readFull = true
		editing = true
	}

	private func frameRow(_ row: DraftCardChannel.Row) -> some View {
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s5) {
			Text(row.label)
				.font(MaskinTypeface.sans(MaskinFontSize.t14))
				.foregroundStyle(MaskinColor.ink5)
				.frame(width: 72, alignment: .leading)
			Text(row.value)
				.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: MaskinFontWeight.w650))
				.foregroundStyle(row.isError ? MaskinColor.danger : MaskinColor.ink)
				.lineLimit(row.label == L10n.tr("Subject") ? 1 : nil)
				.truncationMode(.tail)
				.frame(maxWidth: .infinity, alignment: .leading)
		}
		.padding(.horizontal, MaskinSpace.s5)
		.padding(.vertical, MaskinSpace.s4)
		.accessibilityElement(children: .combine)
	}

	/// The text as sent. Cut after two lines; a hidden copy with no limit says whether it was cut.
	private var bodyText: some View {
		Text(current.body)
			.font(MaskinTypeface.sans(MaskinFontSize.t15))
			.lineSpacing(MaskinSpace.s2)
			.foregroundStyle(MaskinColor.ink)
			.lineLimit(showAll ? nil : DraftCardChannel.previewLineLimit)
			.multilineTextAlignment(.leading)
			.frame(maxWidth: .infinity, alignment: .leading)
			.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { if !showAll { cutHeight = $0 } }
			.background(alignment: .top) {
				Text(current.body)
					.font(MaskinTypeface.sans(MaskinFontSize.t15))
					.lineSpacing(MaskinSpace.s2)
					.fixedSize(horizontal: false, vertical: true)
					.frame(maxWidth: .infinity, alignment: .leading)
					.hidden()
					.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { fullHeight = $0 }
			}
	}

	private var showAllButton: some View {
		Button {
			withAnimation(MaskinMotion.standard) { showAll.toggle() }
			if showAll { readFull = true }
		} label: {
			Text(showAll ? DraftCardChannel.hideDraftLabel : DraftCardChannel.showFullDraftLabel)
				.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: .semibold))
				.foregroundStyle(MaskinColor.ink3)
				.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
				.contentShape(Rectangle())
		}
		.buttonStyle(.maskinPressed)
	}

	private var bodyEditor: some View {
		DraftBodyEditor(
			text: Binding(
				get: { current.body },
				set: { value in
					var next = current
					next.body = value
					keep(next)
				}),
			isEnabled: !isApproving, accessibilityLabel: preview.kind == "linkedin_post" ? L10n.tr("Post text") : L10n.tr("Message text"))
	}

	/// What the agent asked beside the draft, and why it suggests yes. Read only: the buttons below
	/// are the answer.
	private func questionNote(_ note: DraftQuestionNote) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s1) {
			Text(note.question)
				.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: .semibold))
				.foregroundStyle(MaskinColor.ink2)
			if let reason = note.reason {
				Text(reason)
					.font(MaskinTypeface.sans(MaskinFontSize.t14))
					.foregroundStyle(MaskinColor.ink3)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.fixedSize(horizontal: false, vertical: true)
		.accessibilityElement(children: .combine)
	}

	// MARK: Footer

	/// The one line that replaces the open card once the draft has gone, or been declined. Nil while the
	/// card is still asking.
	private var foldedLine: FoldedLine? {
		switch preview.delivery {
		case .sent:
			return FoldedLine(text: channel.sentLine(at: sentAt), systemImage: "checkmark", showsView: true)
		case .approved:
			return FoldedLine(text: channel.progressLabel, systemImage: nil, showsView: false)
		case .draft, nil:
			if isSkipped {
				return FoldedLine(
					text: channel.declinedLine(at: declinedAt), systemImage: "xmark", showsView: false)
			}
			return nil
		}
	}

	private struct FoldedLine {
		let text: String
		let systemImage: String?
		let showsView: Bool
	}

	/// Sent, declined or on its way: one row in the open card's place, with View email for a send.
	private func folded(_ line: FoldedLine) -> some View {
		HStack(spacing: MaskinSpace.s3) {
			status(line.text, systemImage: line.systemImage, progress: line.systemImage == nil)
				.frame(maxWidth: .infinity, alignment: .leading)
				.accessibilityFocused($replacementFocused)
			if line.showsView {
				Button {
					open(LinkedTarget(kind: .object, uuid: object.id))
				} label: {
					Text(channel.viewLabel)
						.font(MaskinTypeface.sans(MaskinFontSize.t13, weight: MaskinFontWeight.w650, relativeTo: .footnote))
						.foregroundStyle(MaskinColor.ink3)
						.frame(minHeight: MaskinSpace.touchMin)
						.contentShape(Rectangle())
				}
				.buttonStyle(.maskinPressed)
				.accessibilityLabel("\(channel.viewLabel): \(title)")
			}
		}
		.padding(.horizontal, MaskinSpace.s6)
		.accessibilityElement(children: .contain)
	}

	/// A send that failed: what went wrong in plain words, that nothing was sent, and Try again. It
	/// takes the open card's place; the text the reader changed is kept for the next try.
	private func errorCard(_ message: String) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			Text(channel.failureTitle)
				.maskinText(.subhead).fontWeight(.semibold)
				.foregroundStyle(MaskinColor.danger)
				.frame(maxWidth: .infinity, alignment: .leading)
				.accessibilityFocused($replacementFocused)
			Text(channel.failureLine(message, keptChanges: edit != nil))
				.maskinText(.caption)
				.foregroundStyle(MaskinColor.ink3)
				.multilineTextAlignment(.leading)
				.fixedSize(horizontal: false, vertical: true)
				.frame(maxWidth: .infinity, alignment: .leading)
			sendButton
			if onSkipped != nil { dontSendButton }
		}
		.padding(.horizontal, MaskinSpace.s6)
		.padding(.vertical, MaskinSpace.s5)
		.accessibilityElement(children: .contain)
	}

	@ViewBuilder
	private var footer: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			editedRow
			actions
			sendButton
			if let line = reasonLine {
				// Wraps to as many lines as it needs, like the question note: never cut with dots.
				Text(line)
					.maskinText(.caption)
					.foregroundStyle(channel.hasNoRecipient ? MaskinColor.danger : MaskinColor.ink4)
					.multilineTextAlignment(.leading)
					.frame(maxWidth: .infinity, alignment: .leading)
					.fixedSize(horizontal: false, vertical: true)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
	}

	/// Why Send is off for want of something the draft lacks.
	private var reasonLine: String? {
		if channel.hasNoRecipient { return channel.noRecipientLine }
		guard preview.canApprove else { return nil }
		return channel.blockedLine(body: current.body, subject: current.subject, limit: limit)
	}

	private func status(_ text: String, systemImage: String? = nil, progress: Bool = false) -> some View {
		HStack(spacing: MaskinSpace.s3) {
			if progress {
				ProgressView().controlSize(.small)
			} else if let systemImage {
				Image(systemName: systemImage).accessibilityHidden(true)
			}
			Text(text)
		}
		.maskinText(.caption).fontWeight(.semibold)
		.foregroundStyle(MaskinColor.ink4)
		.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
		.accessibilityElement(children: .combine)
	}

	/// "Edited" and the way back to the agent's text.
	@ViewBuilder
	private var editedRow: some View {
		if edit != nil, !editing {
			HStack(spacing: MaskinSpace.s4) {
				Text("Edited")
					.font(MaskinTypeface.sans(MaskinFontSize.t12, weight: .bold))
					.foregroundStyle(MaskinColor.successStrong)
					.frame(maxWidth: .infinity, alignment: .leading)
				Button {
					MaskinHaptics.play(.selection)
					withAnimation(MaskinMotion.standard) { keep(original) }
				} label: {
					Text("Undo changes")
						.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: .semibold))
						.foregroundStyle(MaskinColor.ink)
						.padding(.horizontal, MaskinSpace.s4)
						.frame(minHeight: MaskinSpace.touchMin)
						.contentShape(Rectangle())
				}
				.buttonStyle(.maskinPressed)
				.accessibilityHint("Puts back the text the agent wrote")
			}
		}
	}

	/// Copy, Skip and Edit share one row; while editing, Discard changes and Done take it.
	@ViewBuilder
	private var actions: some View {
		if editing {
			HStack(spacing: MaskinSpace.s4) {
				secondary(L10n.tr("Discard changes")) {
					keep(original)
					editing = false
				}
				secondary(L10n.tr("Done")) { editing = false }
			}
		} else {
			HStack(spacing: MaskinSpace.s4) {
				secondary(L10n.tr("Copy")) { Clipboard.copy(current.body) }
				if onSkipped != nil { dontSendButton }
				if canEdit {
					secondary(L10n.tr("Edit")) { startEditing() }
				}
			}
		}
	}

	/// Don't send: tells the agent the person declined, and folds the card to the declined line.
	private var dontSendButton: some View {
		secondary(channel.declineLabel, hint: L10n.tr("Tells the agent not to send this draft")) {
			declinedAt = DraftCardChannel.clock(Date())
			skipped = true
			onSkipped?()
		}
		.disabled(isApproving)
	}

	private func secondary(_ label: String, hint: String? = nil, action: @escaping () -> Void) -> some View {
		Button {
			MaskinHaptics.play(.light)
			action()
		} label: {
			Text(label)
				.maskinText(.subhead).fontWeight(.semibold)
				.foregroundStyle(MaskinColor.ink)
				.lineLimit(1)
				.minimumScaleFactor(0.8)
				.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin)
				.background(MaskinSurface.fill, in: Capsule())
		}
		.buttonStyle(.maskinPressed(.shrink))
		.accessibilityLabel("\(label) \(question)")
		.accessibilityHint(hint ?? "")
	}

	/// The one primary button: it names the action, takes its own full row, and reads Try again
	/// after a failed send.
	private var sendButton: some View {
		let failed: Bool = {
			if case .failed? = phase { return true }
			return false
		}()
		let enabled =
			preview.canApprove && current.isApprovable(isEmail: isEmail, limit: limit) && !channel.hasNoRecipient && !isApproving
			&& !isSkipped && store != nil
		let reading = mustReadFirst && !failed && !isApproving
		let label =
			isApproving
			? channel.progressLabel
			: (failed ? DraftCardChannel.tryAgainLabel : (reading ? channel.readFullLabel : channel.sendLabel))
		return Button(action: {
			if reading {
				MaskinHaptics.play(.light)
				withAnimation(MaskinMotion.standard) {
					showAll = true
					readFull = true
				}
			} else {
				send()
			}
		}) {
			HStack(spacing: MaskinSpace.s3) {
				if isApproving { ProgressView().controlSize(.small).tint(MaskinSurface.onInverse) }
				Text(label)
			}
			.maskinText(.subhead).fontWeight(.semibold)
			.foregroundStyle(MaskinSurface.onInverse)
			.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin)
			.background(MaskinSurface.inverse, in: Capsule())
			.opacity(enabled ? 1 : 0.4)
		}
		.buttonStyle(.maskinPressed(.shrink))
		.disabled(!enabled)
		.accessibilityLabel("\(label): \(question)")
		.accessibilityHint(
			enabled
				? (reading
					? L10n.tr("Opens the full text. Nothing is sent yet") : L10n.tr("Sends the text exactly as shown"))
				: L10n.tr("Something the draft needs is missing"))
	}

	private func send() {
		guard let store else { return }
		let shown = preview
		let text = current
		editing = false
		Task {
			let result = await store.approve(objectID: object.id, preview: shown, edit: text)
			if case .approved(let approved) = result {
				sentAt = DraftCardChannel.clock(Date())
				MaskinHaptics.play(.success)
				onApproved(object.title, approved.body)
			} else {
				MaskinHaptics.play(.warning)
			}
		}
	}
}
