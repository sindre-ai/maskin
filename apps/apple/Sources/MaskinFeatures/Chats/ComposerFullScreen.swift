import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The full-screen view for a long message (spec: full-screen composer). It edits the same draft the
/// bar keeps, so closing it leaves the text where it was and nothing is sent. Nav bar: Close, "Message",
/// Send. Above the keyboard: the formatting row and the mic. Dragging the text down hides the keyboard,
/// which also takes that row away and leaves the footer (notices, attachments, mentions) in view.
///
/// The bar presents this cover and owns the host's send, dictation and the secret check; this view only
/// shows them. Attachments and mentions are read only here: they are added in the bar.
struct ComposerFullScreen: View {
	@Bindable var model: ChatComposerModel
	var isDictating = false
	var showsMic = true
	/// Whether the bar's own Send would work: text or a file, nothing uploading, not over the cap without a file route.
	var canSend = true
	var sendHint: String?
	var onMic: () -> Void = {}
	var onFinishDictation: () -> Void = {}
	/// The host's own send, called as the bar's Send would.
	let onSend: () -> Void
	let onClose: () -> Void
	/// Design review: show the keyboard row without a keyboard.
	var previewKeyboard = false

	@FocusState private var focused: Bool
	/// Send was pressed here and the draft has not cleared yet. The cover closes when it does.
	@State private var sendPending = false
	@State private var sentCount = 0

	static var placeholder: String { L10n.tr("Write or paste your message…") }

	var body: some View {
		NavigationStack {
			ScrollView {
				ComposerTextField(model: model, placeholder: Self.placeholder, lines: 1...100_000, focused: $focused)
					.padding(.horizontal, MaskinSpace.s7)
					.padding(.vertical, MaskinSpace.s5)
					.frame(maxWidth: .infinity, alignment: .topLeading)
			}
			.scrollDismissesKeyboard(.interactively)
			.background(MaskinSurface.card)
			.safeAreaInset(edge: .bottom, spacing: 0) { footer }
			.navigationTitle("Message")
			#if os(iOS)
			.navigationBarTitleDisplayMode(.inline)
			#endif
			.toolbar {
				ToolbarItem(placement: .cancellationAction) { closeButton }
				ToolbarItem(placement: .confirmationAction) { sendButton }
			}
		}
		.task {
			focused = true
			// The text opens at the top, so the person reads from the start.
			model.moveCaretToStart()
		}
		.onChange(of: model.hasContent) { _, now in
			if !now, sendPending { finishSend() }
		}
		// An over-cap send uploads first. If that failed, the draft stays and this was not a send.
		.onChange(of: model.isSplitting) { _, now in
			if !now, model.hasContent { sendPending = false }
		}
		.onChange(of: model.notice) { _, now in
			if now != nil { sendPending = false }
		}
	}

	// MARK: Bars

	private var closeButton: some View {
		Button(action: onClose) {
			Image(systemName: "xmark")
				.maskinSymbol(MaskinFontSize.t17, weight: .semibold)
				.foregroundStyle(MaskinColor.ink)
				.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
				.contentShape(Rectangle())
		}
		.accessibilityLabel("Close")
	}

	@ViewBuilder
	private var sendButton: some View {
		if model.isSplitting {
			ProgressView().frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
				.accessibilityLabel("Sending")
		} else {
			let enabled = canSend && !isDictating
			ComposerCircleButton(
				symbol: "arrow.up", fill: MaskinSurface.inverse, foreground: MaskinSurface.onInverse,
				label: "Send message", weight: .heavy
			) { send() }
			.disabled(!enabled)
			.opacity(enabled ? 1 : 0.35)
			.accessibilityHint(sendHint.map { L10n.tr($0) } ?? "")
		}
	}

	private var showsKeyboardRow: Bool { focused || previewKeyboard }
	private var hasFooter: Bool {
		showsKeyboardRow || model.notice != nil || model.lengthNotice != nil || !model.attachments.isEmpty
			|| !model.mentions.isEmpty
	}

	@ViewBuilder
	private var footer: some View {
		if hasFooter {
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				if let notice = model.notice {
					Text(notice).maskinText(.caption).foregroundStyle(MaskinColor.danger)
						.onTapGesture { model.notice = nil }
				}
				// Over the cap: say why Send is on (the text goes as a file) or off.
				if let lengthNotice = model.lengthNotice {
					Text(lengthNotice).maskinText(.caption).foregroundStyle(MaskinColor.ink2)
				}
				ComposerChips(model: model, readOnly: true)
				if showsKeyboardRow {
					HStack(spacing: 0) {
						ComposerFormatBar { format in
							model.applyFormat(format)
							focused = true
						}
						if showsMic { micControl }
					}
				}
			}
			.padding(.horizontal, MaskinSpace.s7)
			.padding(.vertical, MaskinSpace.s3)
			.frame(maxWidth: .infinity, alignment: .leading)
			.background(MaskinSurface.card)
		}
	}

	@ViewBuilder
	private var micControl: some View {
		if isDictating {
			ComposerDictationDone(action: onFinishDictation)
		} else {
			ComposerCircleButton(
				symbol: "mic", fill: MaskinSurface.inverse, foreground: MaskinSurface.onInverse, label: "Dictate",
				weight: .regular
			) {
				MaskinHaptics.play(.selection)
				onMic()
			}
		}
	}

	// MARK: Send

	private func send() {
		sentCount = model.text.count
		sendPending = true
		MaskinHaptics.play(.light)
		onSend()
		// A send that left the draft in place and is not uploading was refused before it queued
		// (the secret card, a failed queue): keep the view open and do not count it.
		if model.hasContent, !model.isOverLength { sendPending = false }
	}

	/// The draft cleared after Send: the message is queued, so the view closes.
	private func finishSend() {
		sendPending = false
		Analytics.shared.composerExpandedSend(characterCount: sentCount)
		onClose()
	}
}
