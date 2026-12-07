import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The draft card behind the flag chat-draft-card: a draft an agent wants sent, as one card in the
/// conversation: what it is, a frame with where it goes and the exact text as it will be sent (plain
/// text for every channel), Copy, Skip, Edit and one Send button that names the action. Edit changes the text in place; the change is held until
/// Send, which saves and approves it together (the preview's hash binds the approval to that text).
struct LinkedSendDraftCard: View {
	let object: WorkObject
	let preview: ObjectPreview
	/// Tells the agent after a successful approval: the draft's title and the text that was approved.
	var onApproved: (_ title: String?, _ body: String) -> Void = { _, _ in }
	/// Tells the agent the person skipped the draft. Nil where nobody can be told (the Linked
	/// sheet), so the Skip button is not drawn at all.
	var onSkipped: (() -> Void)?

	@Environment(\.linkedItems) private var store
	/// What the reader has typed over the draft; nil while the draft reads as the agent wrote it.
	@State private var edit: DraftEdit?
	@State private var editing = false
	/// Skip was pressed on this device; the card then reads Skipped.
	@State private var skipped: Bool
	/// The text is cut at a dozen lines until the reader opens it.
	@State private var showAll = false
	@State private var fullHeight: CGFloat = 0
	@State private var cutHeight: CGFloat = 0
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
		return trimmed.isEmpty ? "Untitled" : trimmed
	}

	private var channel: DraftCardChannel { DraftCardChannel(preview: preview, agentName: agentName) }
	private var phase: DraftApprovalPhase? { store?.phase(of: object.id) }
	private var isApproving: Bool { phase == .approving }
	private var isSkipped: Bool { skipped || skippedInChat }
	private var isOpenDraft: Bool { preview.delivery == nil || preview.delivery == .draft }

	private var isEmail: Bool { preview.kind == "email" }
	private var original: DraftEdit { DraftEdit(preview: preview) }
	private var current: DraftEdit { edit ?? original }
	/// A draft not yet approved or sent can be edited (read only while it is being approved).
	private var canEdit: Bool { store != nil && isOpenDraft && !isSkipped }
	private var textCut: Bool { fullHeight > cutHeight + 1 }

	private func keep(_ new: DraftEdit) {
		edit = new == original ? nil : new
		if case .failed? = phase { store?.clearApprovalFailure(object.id) }
	}

	var body: some View {
		LinkedCardChrome {
			VStack(alignment: .leading, spacing: 0) {
				head
				Rectangle().fill(MaskinSurface.separator).frame(height: 1)
				content
			}
		}
		.accessibilityElement(children: .contain)
		// A draft that was read again (it changed, or it was approved) starts from its new text.
		.onChange(of: preview.contentHash) {
			edit = nil
			editing = false
		}
	}

	private var head: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s3) {
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				LinkedKindChip(text: preview.label)
				Text(title)
					.maskinText(.subhead).fontWeight(.semibold)
					.foregroundStyle(MaskinColor.ink)
					.multilineTextAlignment(.leading)
					.frame(maxWidth: .infinity, alignment: .leading)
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

	/// The channel's header rows, then the text exactly as it will be sent.
	private var draftFrame: some View {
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

	private func frameRow(_ row: DraftCardChannel.Row) -> some View {
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s5) {
			Text(row.label)
				.font(MaskinTypeface.sans(MaskinFontSize.t14))
				.foregroundStyle(MaskinColor.ink5)
				.frame(width: 72, alignment: .leading)
			Text(row.value)
				.font(MaskinTypeface.sans(MaskinFontSize.t14, weight: MaskinFontWeight.w650))
				.foregroundStyle(row.isError ? MaskinColor.danger : MaskinColor.ink)
				.lineLimit(row.label == "Subject" ? 1 : nil)
				.truncationMode(.tail)
				.frame(maxWidth: .infinity, alignment: .leading)
		}
		.padding(.horizontal, MaskinSpace.s5)
		.padding(.vertical, MaskinSpace.s4)
		.accessibilityElement(children: .combine)
	}

	/// The text as sent. Cut after a dozen lines; a hidden copy with no limit says whether it was cut.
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
		} label: {
			Text(showAll ? "Show less" : "Show all")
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
			isEnabled: !isApproving, accessibilityLabel: preview.kind == "linkedin_post" ? "Post text" : "Message text")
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

	@ViewBuilder
	private var footer: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			switch preview.delivery {
			case .sent:
				status(channel.sentLine, systemImage: "checkmark")
			case .approved:
				status(DraftCardChannel.sendingLabel, progress: true)
			case .draft, nil:
				if isSkipped {
					status(DraftCardChannel.skippedLine, systemImage: "xmark")
				} else if isApproving {
					status(DraftCardChannel.sendingLabel, progress: true)
					sendButton
				} else {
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
			}
			if case .failed(let message)? = phase {
				Text(DraftCardChannel.failureLine(message, keptChanges: edit != nil))
					.maskinText(.caption)
					.foregroundStyle(MaskinColor.danger)
					.accessibilityLabel(DraftCardChannel.failureLine(message, keptChanges: edit != nil))
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
	}

	/// Why Send is off for want of something the draft lacks.
	private var reasonLine: String? {
		if channel.hasNoRecipient { return channel.noRecipientLine }
		guard preview.canApprove else { return nil }
		return channel.blockedLine(body: current.body, subject: current.subject)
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
				secondary("Discard changes") {
					keep(original)
					editing = false
				}
				secondary("Done") { editing = false }
			}
		} else {
			HStack(spacing: MaskinSpace.s4) {
				secondary("Copy") { Clipboard.copy(current.body) }
				if onSkipped != nil {
					secondary("Skip", hint: "Tells the agent not to send this draft") {
						skipped = true
						onSkipped?()
					}
				}
				if canEdit { secondary("Edit") { editing = true } }
			}
		}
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
				.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin - MaskinSpace.s3)
				.background(MaskinSurface.fill, in: Capsule())
		}
		.buttonStyle(.maskinPressed(.shrink))
		.accessibilityLabel("\(label) \(title)")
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
			preview.canApprove && current.isApprovable(isEmail: isEmail) && !channel.hasNoRecipient && !isApproving
			&& !isSkipped && store != nil
		let label = isApproving ? DraftCardChannel.sendingLabel : (failed ? DraftCardChannel.tryAgainLabel : channel.sendLabel)
		return Button(action: send) {
			HStack(spacing: MaskinSpace.s3) {
				if isApproving { ProgressView().controlSize(.small).tint(MaskinSurface.onInverse) }
				Text(label)
			}
			.maskinText(.subhead).fontWeight(.semibold)
			.foregroundStyle(MaskinSurface.onInverse)
			.frame(maxWidth: .infinity, minHeight: MaskinSpace.touchMin - MaskinSpace.s3)
			.background(MaskinSurface.inverse, in: Capsule())
			.opacity(enabled ? 1 : 0.4)
		}
		.buttonStyle(.maskinPressed(.shrink))
		.disabled(!enabled)
		.accessibilityLabel("\(label): \(title)")
		.accessibilityHint(enabled ? "Sends the text exactly as shown" : "Something the draft needs is missing")
	}

	private func send() {
		guard let store else { return }
		let shown = preview
		let text = current
		editing = false
		Task {
			let result = await store.approve(objectID: object.id, preview: shown, edit: text)
			if case .approved(let approved) = result {
				MaskinHaptics.play(.success)
				onApproved(object.title, approved.body)
			} else {
				MaskinHaptics.play(.warning)
			}
		}
	}
}
