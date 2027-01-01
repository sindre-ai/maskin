import MaskinCore
import MaskinDesign
import MaskinUI
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
#if os(iOS)
import UIKit
#endif

/// Floating (glass, over a thread) or inline (a filled card inside a sheet or a feed card).
public enum MaskinComposerVariant: Sendable { case floating, inline }

/// How a host dresses the one composer. Spec 7 §1 → the use table.
public struct MaskinComposerConfig {
	public var variant: MaskinComposerVariant = .floating
	/// "Message {name}"; "Reply in thread"; "Type your answer…".
	public var placeholder: String
	public var showsAttach = true
	public var showsMic = true
	/// False for the Hold reason field, whose sheet commits the text.
	public var showsSend = true
	/// Where a live conversation can start. By default the "Live conversation" row of the + menu; with `liveAsDisc`
	/// a black waveform disc beside dictation instead (spec: the disc in a chat with one agent, the + menu row
	/// where a room has several).
	public var goLive: (() -> Void)? = nil
	public var liveAsDisc = false
	/// People and agents the `@` popover offers for a query.
	public var suggestions: (String) -> [ChatParticipant] = { _ in [] }
	/// Who is already in the conversation: the popover lists them first.
	public var inConversation: Set<String> = []
	/// Everyone `@` can tag, with roles. When set it replaces `suggestions`.
	public var roster: MentionRoster? = nil
	/// Told when the field gains or loses focus (For you hides its quick-question chips while typing).
	public var onFocusChange: ((Bool) -> Void)? = nil
	/// Outside chat the "+" has no attach menu: when set, tapping it calls this instead (a toast stub
	/// today). Nil keeps the chat attach menu.
	public var onPlus: (() -> Void)? = nil
	/// Outside chat the mic does not dictate: when set, tapping it calls this instead (a toast stub).
	public var onMic: (() -> Void)? = nil
	/// What `/` lists and creates. Nil: `/` is plain text.
	public var slash: SlashSource? = nil

	/// Chat and thread screens only: a quiet control opens the full-screen view once the text is long.
	public var offersExpand = false

	public init(
		variant: MaskinComposerVariant = .floating, placeholder: String, showsAttach: Bool = true,
		showsMic: Bool = true, showsSend: Bool = true, goLive: (() -> Void)? = nil,
		suggestions: @escaping (String) -> [ChatParticipant] = { _ in [] }, inConversation: Set<String> = [],
		roster: MentionRoster? = nil, onFocusChange: ((Bool) -> Void)? = nil,
		onPlus: (() -> Void)? = nil, onMic: (() -> Void)? = nil, slash: SlashSource? = nil,
		offersExpand: Bool = false, liveAsDisc: Bool = false
	) {
		self.liveAsDisc = liveAsDisc
		self.slash = slash
		self.offersExpand = offersExpand
		self.variant = variant
		self.placeholder = placeholder
		self.showsAttach = showsAttach
		self.showsMic = showsMic
		self.showsSend = showsSend
		self.goLive = goLive
		self.suggestions = suggestions
		self.inConversation = inConversation
		self.roster = roster
		self.onFocusChange = onFocusChange
		self.onPlus = onPlus
		self.onMic = onMic
	}
}

/// The one composer, everywhere a message is typed (spec 7 §1, Chat redesign 34). Left to right, bottom-aligned as
/// the field grows: `[+] [field] [mic | send | stop]`: the plus, the text and one button. The quote strip and attachment
/// chips sit inside the bar above the field; the `+` menu and the `@` popover float 8pt above it.
///
/// **Embedding.** Pin it to the keyboard from the host:
/// ```swift
/// ScrollView { … }
///     .scrollDismissesKeyboard(.interactively)   // drag the list down to dismiss
///     .safeAreaInset(edge: .bottom) {
///         MaskinComposer(model: composer, config: config, busy: store.isWorking, onStop: stop, onSend: send)
///             .padding(.horizontal, MaskinSpace.s7).padding(.bottom, MaskinSpace.s4)
///     }
/// ```
/// The host owns `onSend` (call `model.take()`), `busy` (agent typing, streaming or working) and
/// `onStop`. Call `model.bind(conversationID:)` once so the draft is restored and saved per chat.
struct MaskinComposer: View {
	@Bindable var model: ChatComposerModel
	let config: MaskinComposerConfig
	/// An agent is typing, streaming or working: Stop takes the last slot while the field is empty.
	var busy = false
	var onStop: (() -> Void)?
	/// A control that sits inside the bar, above the field (the item page's Comment / Message chip).
	var topAccessory: AnyView?
	/// A host whose send drops files sets why a file alone cannot go (the item bar in Message agent
	/// mode). Send then stays off while the field has no words, and this shows under the bar.
	var needsWords: String?
	let onSend: () -> Void

	init(
		model: ChatComposerModel, config: MaskinComposerConfig, busy: Bool = false,
		onStop: (() -> Void)? = nil, topAccessory: AnyView? = nil, needsWords: String? = nil,
		onSend: @escaping () -> Void
	) {
		self.model = model
		self.config = config
		self.busy = busy
		self.onStop = onStop
		self.topAccessory = topAccessory
		self.needsWords = needsWords
		self.onSend = onSend
		_showsFormatting = State(initialValue: ComposerFormatting.isShown(actorID: model.selfActorID))
	}

	/// Design-review states that have no real trigger in a preview or a test.
	struct Preview {
		var dictating = false
		var trayOpen = false
		var dropTargeted = false
		var formattingOpen = false
	}

	var preview: Preview?

	@FocusState private var focused: Bool
	@State private var trayOpen = false
	/// The formatting row above the field. Off until the person picks "Show formatting"; remembered per person.
	@State private var showsFormatting: Bool
	/// Where the bar's top edge sits on screen: the + menu may not be taller than the room above it.
	@State private var barTop: CGFloat = .infinity
	/// The + menu card's measured height, so its offset holds at any text size. Nil until it has been laid out.
	@State private var attachMenuHeight: CGFloat?
	@State private var dropTargeted = false
	@State private var showPhotos = false
	@State private var showFiles = false
	@State private var photoItems: [PhotosPickerItem] = []
	@State private var dictating = false
	/// The full-screen view for a long message is open (chat and thread screens only).
	@State private var expanded = false
	/// Send was pressed in the full-screen view and the draft holds a secret: the view closes first, so the
	/// host's secret card can show, and the send runs once it is gone.
	@State private var pendingSend = false
	/// The text field's height, and the height of six lines in the same font: the field has stopped growing when they meet.
	@State private var fieldHeight = 0.0
	@State private var capHeight = 0.0
	@State private var dictationBase = ""
	/// What went wrong with the microphone, shown once with a way to Settings.
	@State private var voiceProblem: String?
	#if os(iOS)
	@State private var dictation = Dictation()
	@State private var showCamera = false
	@State private var showScanner = false
	@Environment(\.openURL) private var openURL
	#endif
	/// Present in the app; absent in previews, where the alert falls back to iOS Settings.
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@Environment(\.accessibilityReduceMotion) private var reduceMotion

	/// 40pt circles, each inside a 44pt hit frame.
	static let control: CGFloat = MaskinSpace.touchMin - MaskinSpace.s2
	private static let maxLines = 6
	private var shape: RoundedRectangle {
		RoundedRectangle(cornerRadius: MaskinRadius.composer, style: .continuous)
	}

	private var isDictating: Bool { preview?.dictating ?? dictating }
	private var isTrayOpen: Bool { preview?.trayOpen ?? trayOpen }
	private var isDropTargeted: Bool { preview?.dropTargeted ?? dropTargeted }
	/// Only where the `+` menu is the chat one: a Hold reason or a comment box has no formatting row.
	private var offersFormatting: Bool { config.showsAttach && config.onPlus == nil }
	var isFormattingShown: Bool { offersFormatting && !isDictating && (preview?.formattingOpen ?? showsFormatting) }

	var lastSlot: ComposerLastSlot {
		ComposerLastSlot.resolve(
			hasContent: model.hasContent, busy: busy && onStop != nil,
			showsMic: config.showsMic && micAvailable, showsSend: config.showsSend)
	}

	/// Why Send is off for a rule the model leaves to the host (see `ComposerSendGate`).
	private var gateBlocker: String? {
		ComposerSendGate.blocker(
			hasWords: !model.trimmedText.isEmpty, hasFiles: !model.attachments.isEmpty,
			editing: model.editing != nil, needsWords: needsWords)
	}

	private var canSend: Bool { model.canSend && gateBlocker == nil }

	/// The expand control shows once the text is long or the field is at its line cap.
	private var showsExpand: Bool {
		#if os(iOS)
		return config.offersExpand && !isDictating
			&& ComposerExpand.shows(characterCount: model.text.count, fieldHeight: fieldHeight, capHeight: capHeight)
		#else
		return false
		#endif
	}

	private var micAvailable: Bool {
		#if os(iOS)
		return true
		#else
		return preview != nil
		#endif
	}

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			bar
			if let notice = model.notice {
				Text(notice).maskinText(.caption).foregroundStyle(MaskinColor.danger)
					.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, MaskinSpace.s5)
					.onTapGesture { model.notice = nil }
			}
			// Over the cap: say why Send is on (the text goes as a file) or off, never a bare grey arrow.
			if let lengthNotice = model.lengthNotice {
				Text(lengthNotice).maskinText(.caption).foregroundStyle(MaskinColor.ink2)
					.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, MaskinSpace.s5)
			}
			if let gateBlocker {
				Text(gateBlocker).maskinText(.caption).foregroundStyle(MaskinColor.ink2)
					.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, MaskinSpace.s5)
			}
			#if os(iOS)
			// Only when something is wrong (the phone took over, the server heard nothing): stays after Done.
			if let note = dictation.engineNote {
				Text(note).maskinText(.caption).foregroundStyle(MaskinColor.ink2)
					.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, MaskinSpace.s5)
			}
			#endif
		}
		.animation(MaskinMotion.quick, value: model.linkBarOpen)
		.animation(MaskinMotion.quick, value: lastSlot)
		.animation(MaskinMotion.quick, value: isDictating)
		.animation(MaskinMotion.quick, value: model.attachments.map(\.id))
		.animation(MaskinMotion.quick, value: ComposerQuoteStrip.content(for: model)?.label)
		.onChange(of: model.focusRequest) { _, _ in focused = true }
		.onChange(of: model.pastedLink) { _, pasted in
			guard let pasted else { return }
			AccessibilityNotification.Announcement(L10n.tr("Linked to {{address}}.", ["address": pasted.address])).post()
		}
		.onChange(of: model.text) { _, _ in if trayOpen { trayOpen = false } }
		.onChange(of: focused) { _, now in
			if now, trayOpen { trayOpen = false }
			config.onFocusChange?(now)
		}
		.onDisappear { trayOpen = false }
		.pickers(self)
		.voiceLifecycle(self)
		.expandedCover(self)
	}

	// MARK: Bar

	private var bar: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			if let topAccessory {
				topAccessory
			}
			if let quote = ComposerQuoteStrip.content(for: model) {
				ComposerQuoteStrip(label: quote.label, text: quote.text, onClear: model.clearQuote)
					.padding(.top, MaskinSpace.s2)
					.transition(.opacity)
			}
			if !model.attachments.isEmpty || !model.mentions.isEmpty {
				ComposerChips(model: model)
					.padding(.top, MaskinSpace.s2)
					.transition(.opacity)
			}
			if isFormattingShown {
				ComposerFormatBar { format in
					model.applyFormat(format)
					focused = true
				}
				.transition(.opacity)
			}
			if !isDictating, let link = model.linkBar {
				ComposerLinkStrip(
					address: link.address, onOpen: { openLink(link.address) },
					onApply: { model.setLinkAddress($0) },
					onRemove: {
						model.removeLinkUnderSelection()
						focused = true
					},
					onClose: { model.closeLinkBar() }
				)
				.transition(.opacity)
			}
			row
		}
		// Spec 7 §1: bar padding 6, gap 8.
		.padding(MaskinSpace.s3)
		.background { surface }
		.onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).minY }) { barTop = $0 }
		.overlay {
			if isDropTargeted {
				shape.strokeBorder(
					MaskinColor.sig, style: StrokeStyle(lineWidth: MaskinSpace.s1, dash: [MaskinSpace.s3, MaskinSpace.s2]))
			}
		}
		.overlay(alignment: .top) { suggestionList }
		.overlay(alignment: .topLeading) { attachMenu }
		.animation(MaskinMotion.quick, value: isDropTargeted)
		.animation(MaskinMotion.quick, value: isFormattingShown)
	}

	/// The standard bar for every host: white, hairline border, soft shadow (`variant` no longer
	/// changes how it looks).
	private var surface: some View {
		shape.fill(MaskinSurface.card)
			.overlay(shape.strokeBorder(MaskinSurface.line, lineWidth: 0.5))
			.shadow(color: MaskinColor.overlayDim.opacity(0.12), radius: MaskinSpace.s7, y: MaskinSpace.s2)
	}

	private var row: some View {
		HStack(alignment: .bottom, spacing: MaskinSpace.s4) {
			// One field in one slot for both states. Moving it between branches makes SwiftUI build a
			// new field, which loses focus: the keyboard dropped and the thread jumped when dictation began.
			if isDictating {
				ComposerDictationLeading(onDiscard: discardDictation)
			} else if config.showsAttach {
				attachButton
			}
			field(placeholder: isDictating ? L10n.tr("Listening…") : config.placeholder)
			if isDictating {
				ComposerDictationDone(action: finishDictation)
			} else {
				lastSlotButton
				if showsLiveDisc { liveDisc }
			}
		}
	}

	/// The black Live disc beside dictation: only while the bar is at rest (empty, nothing working).
	private var showsLiveDisc: Bool {
		ComposerLiveDisc.isShown(
			asDisc: config.liveAsDisc, offersLive: config.goLive != nil, hasContent: model.hasContent,
			busy: busy && onStop != nil)
	}

	private var liveDisc: some View {
		ComposerCircleButton(
			symbol: "waveform", fill: MaskinSurface.inverse, foreground: MaskinSurface.onInverse, label: "Live",
			weight: .semibold
		) {
			MaskinHaptics.play(.selection)
			config.goLive?()
		}
		.transition(.opacity)
	}

	// MARK: Field

	private func field(placeholder: String) -> some View {
		ComposerTextField(model: model, placeholder: placeholder, lines: 1...Self.maxLines, focused: $focused)
			.onGeometryChange(for: Double.self, of: { Double($0.size.height) }) { fieldHeight = $0 }
			.background(alignment: .topLeading) { capProbe }
			.padding(.vertical, MaskinSpace.s4)
			.frame(minHeight: Self.control)
			.padding(.vertical, MaskinSpace.s1)
			.padding(.leading, config.showsAttach && !isDictating ? 0 : MaskinSpace.s5)
			// Room for the expand control, so text never runs under it.
			.padding(.trailing, showsExpand ? MaskinSpace.touchMin - MaskinSpace.s3 : MaskinSpace.s1)
			.frame(maxWidth: .infinity)
			.overlay(alignment: .topTrailing) { expandButton }
			#if os(iOS)
			.background {
				ComposerImagePasteHook(
					isFocused: focused, onImage: { model.attach([.image($0)]) }, onFile: { model.attach([.file($0)]) },
					hasSelection: { model.selection.map { !$0.isEmpty } ?? false },
					onLinkPaste: { model.pasteLink($0) })
			}
			#endif
	}

	// MARK: Expand

	/// Six lines of the field's own font, laid out but never seen: its height is the field's line cap.
	private var capProbe: some View {
		Text(Array(repeating: "0", count: Self.maxLines).joined(separator: "\n"))
			.font(MaskinTypeface.sans(MaskinFontSize.t16, relativeTo: .body))
			.fixedSize()
			.onGeometryChange(for: Double.self, of: { Double($0.size.height) }) { capHeight = $0 }
			.opacity(0)
			.accessibilityHidden(true)
	}

	/// Quiet by design: a small muted glyph, no fill and no border, inside a 44pt target.
	@ViewBuilder
	private var expandButton: some View {
		if showsExpand {
			Button {
				MaskinHaptics.play(.selection)
				openExpanded()
			} label: {
				Image(systemName: "arrow.up.left.and.arrow.down.right")
					.maskinSymbol(MaskinFontSize.t12, weight: .regular)
					.foregroundStyle(MaskinColor.ink3.opacity(0.7))
					.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
					.contentShape(Rectangle())
			}
			.buttonStyle(.maskinPressed)
			.accessibilityLabel("Expand to full screen")
			.transition(.opacity)
		}
	}

	fileprivate func openExpanded() {
		// The bar lets go of the keyboard and the + menu; the full-screen view takes focus itself.
		focused = false
		trayOpen = false
		Analytics.shared.composerExpanded(characterCount: model.text.count)
		expanded = true
	}

	fileprivate func closeExpanded() {
		expanded = false
		if dictating { finishDictation() }
	}

	/// Send from the full-screen view is the host's own send. A draft holding a secret first closes the
	/// view, so the host's secret card is not hidden behind it, then goes to the host with the draft intact.
	fileprivate func sendFromExpanded() {
		if SecretScanner.firstSecret(in: model.text) != nil {
			pendingSend = true
			expanded = false
			return
		}
		onSend()
	}

	fileprivate func expandedDismissed() {
		if pendingSend {
			pendingSend = false
			onSend()
		} else if model.hasContent {
			focused = true
		}
	}

	// MARK: Last slot

	@ViewBuilder
	private var lastSlotButton: some View {
		ZStack {
			switch lastSlot {
			case .mic:
				micButton
			case .send:
				sendButton
			case .stop:
				Button {
					MaskinHaptics.play(.selection)
					onStop?()
				} label: {
					RoundedRectangle(cornerRadius: MaskinRadius.tag2, style: .continuous)
						.fill(MaskinSurface.onInverse)
						.frame(width: MaskinSpace.s7, height: MaskinSpace.s7)
						.frame(width: Self.control, height: Self.control)
						.background(MaskinSurface.inverse, in: Circle())
						.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
						.contentShape(Circle())
				}
				.buttonStyle(.maskinPressed(.shrink))
				.accessibilityLabel("Stop")
				.transition(.opacity)
			case .none:
				EmptyView()
			}
		}
	}

	private var sendButton: some View {
		ComposerCircleButton(
			symbol: "arrow.up", fill: MaskinSurface.inverse, foreground: MaskinSurface.onInverse, label: "Send",
			weight: .heavy
		) {
			MaskinHaptics.play(.light)
			onSend()
			// Sent: drop the keyboard so the reply gets the whole window. Tapping the field brings it back.
			focused = false
		}
		.disabled(!canSend)
		.opacity(canSend ? 1 : 0.35)
		.accessibilityHint(gateBlocker ?? model.sendBlocker ?? "")
		#if !os(watchOS) && !os(tvOS)
		.keyboardShortcut(.return, modifiers: .command)
		#endif
		.transition(.opacity)
	}

	private var micButton: some View {
		ComposerCircleButton(
			symbol: "mic", fill: showsLiveDisc ? Color.clear : MaskinSurface.inverse,
			foreground: showsLiveDisc ? MaskinColor.ink3 : MaskinSurface.onInverse, label: "Dictate",
			weight: .regular
		) {
			MaskinHaptics.play(.selection)
			if let onMic = config.onMic { onMic() } else { startDictation() }
		}
		.transition(.opacity)
	}

	// MARK: Attach

	private var attachButton: some View {
		ComposerCircleButton(
			symbol: "plus", fill: MaskinSurface.fill, foreground: MaskinColor.ink3,
			label: isTrayOpen ? "Close attach menu" : "Attach", weight: .semibold,
			rotation: isTrayOpen ? 45 : 0
		) {
			MaskinHaptics.play(.selection)
			if let onPlus = config.onPlus {
				onPlus()
				return
			}
			// Opening the menu puts the keyboard away first: the menu is up to 7 rows tall and floats above
			// the bar, so with the keyboard up it ran down behind it and lost its lower rows.
			if !trayOpen { focused = false }
			withAnimation(reduceMotion ? nil : MaskinMotion.standard) { trayOpen.toggle() }
		}
	}

	private var attachActions: [ComposerAttachAction] {
		#if os(iOS)
		ComposerAttachAction.available(
			hasCamera: CameraPicker.isAvailable, canScan: DocumentScanner.isAvailable, clipboardHasImage: UIPasteboard.general.hasImages,
			showsFormatting: showsFormatting, offersLive: config.goLive != nil && !config.liveAsDisc)
		#else
		ComposerAttachAction.available(
			hasCamera: false, clipboardHasImage: false, showsFormatting: showsFormatting, offersLive: config.goLive != nil && !config.liveAsDisc)
		#endif
	}

	/// The room above the bar, less the status bar, navigation bar and the 8pt gap. Never under three
	/// rows, so a short window scrolls the list instead of shrinking it to nothing.
	private var attachMenuMaxHeight: CGFloat {
		max(ComposerAttachMenu.contentHeight(rows: 3), barTop - 120)
	}

	@ViewBuilder
	private var attachMenu: some View {
		if isTrayOpen, !isDictating {
			// Placed by an explicit offset, not an alignment guide: on iPhone the guide did not take and the
			// card opened below the bar, running off the screen. The card's height is known, so the offset
			// does not depend on how a guide resolves. Fade only: a move transition can park the card off its spot.
			let rows = attachActions
			let estimate = min(ComposerAttachMenu.contentHeight(rows: rows.count), attachMenuMaxHeight)
			ComposerAttachMenu(
				actions: rows, maxHeight: attachMenuMaxHeight, onPick: pick, onPasteImages: pasteImages)
				.onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { attachMenuHeight = $0 }
				.offset(y: ComposerAttachMenu.offsetY(height: attachMenuHeight ?? estimate))
				.transition(.opacity)
				.onDisappear { attachMenuHeight = nil }
		}
	}

	private func pick(_ action: ComposerAttachAction) {
		withAnimation(reduceMotion ? nil : MaskinMotion.standard) { trayOpen = false }
		switch action {
		case .photo: showPhotos = true
		case .camera:
			#if os(iOS)
			showCamera = true
			#endif
		case .scan:
			#if os(iOS)
			showScanner = true
			#endif
		case .file: showFiles = true
		case .object:
			// No object search exists in the chat code yet; `/` is where it will hang (reported).
			insertTrigger("/")
		case .person: insertTrigger("@")
		case .showFormatting, .hideFormatting:
			showsFormatting = action == .showFormatting
			ComposerFormatting.setShown(showsFormatting, actorID: model.selfActorID)
		case .live:
			MaskinHaptics.play(.medium)
			config.goLive?()
		case .paste:
			// The row is the system paste button and reports through `onPasteImages`, not through a pick.
			break
		}
	}

	/// Opens a link from the link strip outside the app.
	private func openLink(_ address: String) {
		#if os(iOS)
		if let url = URL(string: address) { openURL(url) }
		#endif
	}

	private func insertTrigger(_ trigger: String) {
		model.insertTrigger(trigger)
		focused = true
	}

	// MARK: Suggestions

	private func mentionCandidates(for query: String) -> [MentionPerson] {
		if let roster = config.roster {
			return roster.candidates(query: query, selfID: model.selfActorID, prioritizing: config.inConversation)
				.filter { person in !model.mentions.contains { $0.id == person.id } }
		}
		return config.suggestions(query).prefix(MentionRoster.maxRows).map {
			MentionPerson(id: $0.id, name: $0.name, kind: $0.kind)
		}
	}

	@ViewBuilder
	private var suggestionList: some View {
		if !isDictating, let match = MentionTrigger.find(in: model.text) {
			MentionSuggestions(
				people: mentionCandidates(for: match.query), query: match.query, inConversation: config.inConversation,
				onPick: { person in
					model.pick(person.mention)
					focused = true
				}
			)
			.alignmentGuide(.top) { $0[.bottom] + MaskinSpace.s4 }
			.transition(.opacity.combined(with: .move(edge: .bottom)))
		} else if !isDictating, let source = config.slash, let match = SlashTrigger.find(in: model.text) {
			SlashSuggestions(
				items: source.rows(query: match.query), isRecent: match.query.isEmpty, query: match.query,
				onPick: { item in
					model.pickSlash(
						markdown: SlashReference.markdown(
							title: item.title, workspaceID: source.workspaceID, objectID: item.id))
					focused = true
				},
				onCreate: { type in
					let query = match.query
					Task {
						if let link = await source.create(type, title: query) {
							model.pickSlash(markdown: link)
							focused = true
						}
					}
				}
			)
			.task(id: match.query) { await source.refresh(query: match.query) }
			.alignmentGuide(.top) { $0[.bottom] + MaskinSpace.s4 }
			.transition(.opacity.combined(with: .move(edge: .bottom)))
		} else if let match = EmojiTrigger.find(in: model.text) {
			let found = EmojiShortcodes.suggestions(for: match.query, limit: 5)
			// The : picker also says when nothing matches.
			EmojiSuggestions(items: found, onPick: { model.pickEmoji($0.emoji) }, query: match.query)
				.alignmentGuide(.top) { $0[.bottom] + MaskinSpace.s4 }
				.transition(.opacity.combined(with: .move(edge: .bottom)))
		}
	}

	// MARK: Files

	fileprivate func addFiles(_ drops: [ComposerDrop]) { model.attach(drops) }

	/// The `+` menu's "Paste image" row: the same chips as a system paste on the field, one for every picture on the
	/// clipboard. The pictures come from the system paste button, so iOS does not ask "Allow Paste".
	fileprivate func pasteImages(_ providers: [NSItemProvider]) {
		let model = model
		Task { @MainActor in
			let pasted = await ClipboardImages.load(providers)
			if pasted.images.isEmpty || pasted.unreadable > 0 {
				model.notice = L10n.tr("Couldn't read an image from the clipboard.")
			}
			// Past the attachment limit `attach` keeps up to the limit and shows its own notice instead.
			model.attach(pasted.images.map { ComposerDrop.image($0) })
		}
	}

	#if os(iOS)
	/// The Permissions page in Settings, where every phone permission is fixed. Without the app's
	/// runtime (a preview) it goes to iOS Settings directly.
	fileprivate func openPermissions() {
		if let runtime {
			runtime.openPermissions()
		} else if let url = URL(string: UIApplication.openSettingsURLString) {
			openURL(url)
		}
	}

	fileprivate func addPhoto(_ data: Data) {
		let name = AttachmentLoading.photoName(index: 0)
		model.attach(name: name, mimeType: "image/jpeg", prepare: AttachmentLoading.image(data: data, name: name))
	}

	/// The scanned pages become one PDF chip, like any other attachment.
	fileprivate func addScan(_ pages: [UIImage]) {
		let name = ScannedDocument.fileName(at: Date())
		model.attach(name: name, mimeType: "application/pdf", prepare: AttachmentLoading.scan(pages: pages, name: name))
	}
	#endif

	// MARK: Dictation

	private func startDictation() {
		#if os(iOS)
		guard !dictation.isListening else { return }
		dictationBase = model.text
		trayOpen = false
		Task {
			await dictation.start(continuous: true, backend: true) { model.text = DictationText.merge(base: dictationBase, transcript: $0) }
			if case .unavailable(let message) = dictation.state {
				voiceProblem = message
				dictation.clearError()
			}
			dictating = dictation.isListening
		}
		#else
		dictationBase = model.text
		dictating = true
		#endif
	}

	private func finishDictation() {
		#if os(iOS)
		// Through the server the last phrase is still being transcribed: keep the dictation bar up
		// until its text is in, so the keyboard doesn't take over mid-word.
		if dictation.usesBackend {
			Task {
				await dictation.finish()
				dictating = false
				if !expanded { focused = true }
			}
			return
		}
		dictation.stop()
		#endif
		dictating = false
		if !expanded { focused = true }
	}

	private func discardDictation() {
		#if os(iOS)
		dictation.stop()
		#endif
		model.text = dictationBase
		dictating = false
	}

	// MARK: Lifecycle

	/// Pickers and the drop/paste targets, kept off `body` so the bar reads top to bottom.
	fileprivate struct Pickers: ViewModifier {
		let composer: MaskinComposer

		func body(content: Content) -> some View {
			let base =
				content
				.photosPicker(
					isPresented: composer.$showPhotos, selection: composer.$photoItems,
					maxSelectionCount: max(1, ChatLimits.maxAttachments - composer.model.attachments.count),
					matching: .any(of: [.images, .videos]))
				.fileImporter(
					isPresented: composer.$showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true
				) { result in
					guard case .success(let urls) = result else { return }
					for url in urls {
						composer.model.attach(
							name: url.lastPathComponent, mimeType: AttachmentLoading.mimeType(for: url),
							prepare: AttachmentLoading.file(at: url))
					}
				}
				.onChange(of: composer.photoItems) { _, items in
					guard !items.isEmpty else { return }
					for (index, item) in items.enumerated() {
						let isMovie = AttachmentLoading.isMovie(item)
						composer.model.attach(
							name: isMovie ? AttachmentLoading.videoName(index: index) : AttachmentLoading.photoName(index: index),
							mimeType: isMovie ? "video/quicktime" : "image/jpeg",
							prepare: AttachmentLoading.media(item, index: index))
					}
					composer.photoItems = []
				}
			// Drop works on iPad and Mac. `pasteDestination` is Mac-only; on iPhone a pasted image or file reaches
			// the bar through `ComposerImagePasteHook` on the field, or the `+` menu's "Paste image" row.
			#if os(macOS)
			base
				.dropDestination(for: ComposerDrop.self) { items, _ in
					composer.addFiles(items)
					return !items.isEmpty
				} isTargeted: { composer.dropTargeted = $0 }
				.pasteDestination(for: ComposerDrop.self) { composer.addFiles($0) }
			#elseif os(iOS)
			base
				.dropDestination(for: ComposerDrop.self) { items, _ in
					composer.addFiles(items)
					return !items.isEmpty
				} isTargeted: { composer.dropTargeted = $0 }
			#else
			base
			#endif
		}
	}

	/// The full-screen view for a long message. iPhone only: other platforms never offer the control.
	fileprivate struct ExpandedCover: ViewModifier {
		let composer: MaskinComposer

		func body(content: Content) -> some View {
			#if os(iOS)
			content.fullScreenCover(isPresented: composer.$expanded, onDismiss: { composer.expandedDismissed() }) {
				ComposerFullScreen(
					model: composer.model, isDictating: composer.isDictating,
					showsMic: composer.config.showsMic && composer.micAvailable, canSend: composer.canSend,
					sendHint: composer.gateBlocker ?? composer.model.sendBlocker,
					onMic: { composer.startDictation() }, onFinishDictation: { composer.finishDictation() },
					onSend: { composer.sendFromExpanded() }, onClose: { composer.closeExpanded() })
			}
			#else
			content
			#endif
		}
	}

	/// Stops the mic when the composer goes away, ends dictation that stopped by itself, shows the
	/// camera, and explains a microphone failure.
	fileprivate struct VoiceLifecycle: ViewModifier {
		let composer: MaskinComposer

		func body(content: Content) -> some View {
			#if os(iOS)
			content
				.onDisappear { composer.dictation.stop() }
				.onChange(of: composer.dictation.isListening) { _, listening in
					if !listening, composer.dictating { composer.dictating = false }
				}
				.onChange(of: composer.dictation.state) { _, state in
					guard case .unavailable(let message) = state else { return }
					composer.dictation.clearError()
					composer.voiceProblem = message
				}
				.fullScreenCover(isPresented: composer.$showCamera) {
					CameraPicker { composer.addPhoto($0) }.ignoresSafeArea()
				}
				.fullScreenCover(isPresented: composer.$showScanner) {
					DocumentScanner { composer.addScan($0) }.ignoresSafeArea()
				}
				.alert(
					"Microphone", isPresented: Binding(get: { composer.voiceProblem != nil }, set: { if !$0 { composer.voiceProblem = nil } })
				) {
					Button("Open Permissions") { composer.openPermissions() }
					Button("OK", role: .cancel) {}
				} message: {
					Text(composer.voiceProblem ?? "")
				}
			#else
			content
			#endif
		}
	}
}

extension MaskinComposer {
	/// Show a state that has no real trigger here (dictating, the `+` menu open, a drag over the bar).
	func composerPreview(_ preview: Preview?) -> MaskinComposer {
		var copy = self
		copy.preview = preview
		return copy
	}
}

private extension View {
	func pickers(_ composer: MaskinComposer) -> some View { modifier(MaskinComposer.Pickers(composer: composer)) }
	func voiceLifecycle(_ composer: MaskinComposer) -> some View {
		modifier(MaskinComposer.VoiceLifecycle(composer: composer))
	}
	func expandedCover(_ composer: MaskinComposer) -> some View {
		modifier(MaskinComposer.ExpandedCover(composer: composer))
	}
}

/// A 40pt circle with a 44pt hit area: `+`, mic, Go live, Send, discard and done.
struct ComposerCircleButton: View {
	let symbol: String
	let fill: Color
	let foreground: Color
	let label: String
	var weight: Font.Weight = .semibold
	var rotation: Double = 0
	let action: () -> Void

	init(
		symbol: String, fill: Color, foreground: Color, label: String, weight: Font.Weight = .semibold,
		rotation: Double = 0, action: @escaping () -> Void
	) {
		self.symbol = symbol
		self.fill = fill
		self.foreground = foreground
		self.label = label
		self.weight = weight
		self.rotation = rotation
		self.action = action
	}

	var body: some View {
		Button(action: action) {
			Image(systemName: symbol)
				.maskinSymbol(MaskinFontSize.t17, weight: weight)
				.foregroundStyle(foreground)
				.rotationEffect(.degrees(rotation))
				.frame(width: MaskinComposer.control, height: MaskinComposer.control)
				.background(fill, in: Circle())
				.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
				.contentShape(Circle())
		}
		.buttonStyle(.maskinPressed)
		.accessibilityLabel(Text(LocalizedStringKey(label)))
	}
}

/// The message field: 16pt regular, grows to six lines then scrolls, Return inserts a newline.
/// From iOS 18 it reports the selection so a format wraps the chosen words; before that a format
/// acts at the end of the text.
struct ComposerTextField: View {
	@Bindable var model: ChatComposerModel
	let placeholder: String
	var lines: ClosedRange<Int> = 1...6
	var focused: FocusState<Bool>.Binding

	var body: some View {
		Group {
			if #available(iOS 18, macOS 15, *) {
				SelectionTextField(model: model, placeholder: placeholder, lines: lines, focused: focused)
			} else {
				TextField(text: $model.text, prompt: prompt, axis: .vertical) { Text("Message") }
					.lineLimit(lines)
					.focused(focused)
			}
		}
		.textFieldStyle(.plain)
		.font(MaskinTypeface.sans(MaskinFontSize.t16, relativeTo: .body))
		.foregroundStyle(MaskinColor.ink)
		.accessibilityLabel(placeholder)
	}

	var prompt: Text { Text(placeholder).foregroundStyle(MaskinColor.ink5) }
}

@available(iOS 18, macOS 15, *)
private struct SelectionTextField: View {
	@Bindable var model: ChatComposerModel
	let placeholder: String
	let lines: ClosedRange<Int>
	var focused: FocusState<Bool>.Binding
	@State private var selection: TextSelection?

	var body: some View {
		TextField(text: $model.text, selection: $selection, prompt: Text(placeholder).foregroundStyle(MaskinColor.ink5), axis: .vertical) {
			Text("Message")
		}
		.lineLimit(lines)
		.focused(focused)
		.onChange(of: selection) { _, new in
			model.selection = offsets(of: new)
			model.selectionMoved()
		}
		.onChange(of: model.selectionRequest) { _, request in
			guard let request else { return }
			selection = textSelection(for: request.range)
		}
	}

	private func offsets(of selection: TextSelection?) -> Range<Int>? {
		guard let selection, case .selection(let range) = selection.indices else { return nil }
		// Not String.distance directly: the selection can hold indices from an older text (cleared
		// after a send, replaced by a draft or dictation) and distance traps on those.
		return TextOffsets.characterOffsets(of: range, in: model.text)
	}

	private func textSelection(for range: Range<Int>) -> TextSelection {
		let text = model.text
		let lower = text.index(text.startIndex, offsetBy: min(range.lowerBound, text.count))
		let upper = text.index(text.startIndex, offsetBy: min(range.upperBound, text.count))
		return TextSelection(range: lower..<upper)
	}
}

// MARK: - Previews

#Preview("Composer gallery — light") { MaskinComposerGallery().preferredColorScheme(.light) }
#Preview("Composer gallery — dark") { MaskinComposerGallery().preferredColorScheme(.dark) }

/// Every state the composer takes, on one screen, for design review.
struct MaskinComposerGallery: View {
	private struct Stub: ChatFileUploading {
		func upload(name: String, mimeType: String, data: Data) async throws -> ChatAttachmentRef {
			ChatAttachmentRef(fileID: UUID().uuidString, name: name, mimeType: mimeType, sizeBytes: data.count)
		}
	}

	@State private var empty = ChatComposerModel(uploader: nil, selfActorID: "me")
	@State private var typed = ChatComposerModel(uploader: nil, selfActorID: "me")
	@State private var quoted = ChatComposerModel(uploader: nil, selfActorID: "me")
	@State private var editing = ChatComposerModel(uploader: nil, selfActorID: "me")
	@State private var attached = ChatComposerModel(uploader: Stub(), selfActorID: "me")
	@State private var hold = ChatComposerModel(uploader: nil, selfActorID: "me")

	private let people = [ChatParticipant(id: "forge", name: "Forge", kind: .agent), ChatParticipant(id: "sam", name: "Sam Berg", kind: .human)]

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: MaskinSpace.s12) {
				section("Floating, empty") {
					MaskinComposer(model: empty, config: .init(placeholder: "Message Forge"), onSend: {})
				}
				section("Floating, with text") {
					MaskinComposer(model: typed, config: .init(placeholder: "Message Forge"), onSend: {})
				}
				section("Busy → Stop") {
					MaskinComposer(model: empty, config: .init(placeholder: "Message Forge"), busy: true, onStop: {}, onSend: {})
				}
				section("Team room → Go live") {
					MaskinComposer(model: empty, config: .init(placeholder: "Message the team", showsMic: false, goLive: {}), onSend: {})
				}
				section("Dictating") {
					MaskinComposer(model: typed, config: .init(placeholder: "Message Forge"), onSend: {})
						.composerPreview(.init(dictating: true))
				}
				section("Replying") {
					MaskinComposer(model: quoted, config: .init(placeholder: "Message Forge"), onSend: {})
				}
				section("Editing") {
					MaskinComposer(model: editing, config: .init(placeholder: "Message Forge"), onSend: {})
				}
				section("Attachments") {
					MaskinComposer(model: attached, config: .init(placeholder: "Message Forge"), onSend: {})
				}
				section("Inline (thread reply)") {
					MaskinComposer(model: empty, config: .init(variant: .inline, placeholder: "Reply in thread"), onSend: {})
				}
				section("Hold reason (inline, no send)") {
					MaskinComposer(
						model: hold, config: .init(variant: .inline, placeholder: "Why hold this?", showsAttach: false, showsSend: false),
						onSend: {})
				}
				section("Attach menu open") {
					MaskinComposer(model: empty, config: .init(placeholder: "Message Forge"), onSend: {})
						.composerPreview(.init(trayOpen: true))
						.padding(.top, 300)
				}
				section("@mention popover") {
					MaskinComposer(
						model: typed, config: .init(placeholder: "Message Forge", suggestions: { _ in people }, inConversation: ["forge"]),
						onSend: {}
					)
					.padding(.top, 120)
				}
			}
			.padding(MaskinSpace.s9)
		}
		.background(MaskinSurface.grouped)
		.task {
			typed.text = "Sounds good, send me the draft when it is ready and flag anything risky."
			quoted.reply(to: "Forge", text: "The importer fix shipped this morning; two insights still need a decision.")
			editing.beginEdit(messageID: "12", originalText: "Yes please, and flag anything risky.")
			attached.text = "Here is the brief"
			attached.attach(name: "Q3 pipeline.pdf", mimeType: "application/pdf") {
				PreparedChatFile(name: "Q3 pipeline.pdf", mimeType: "application/pdf", data: Data(count: 2_000))
			}
			hold.text = "Waiting on legal"
		}
	}

	private func section<Content: View>(_ title: String, @ViewBuilder _ content: () -> Content) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			Text(title).maskinText(.microLabel).foregroundStyle(MaskinColor.ink4)
			content()
		}
	}
}
