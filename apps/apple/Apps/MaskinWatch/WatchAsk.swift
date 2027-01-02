import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Where Home can send the wearer.
enum WatchRoute: Hashable {
	case decisions
	case conversation
	/// An earlier chat opened from the Chats list: its last answer, and Reply into the same chat.
	case openedChat
	/// New chat: the agents a person can start a chat with.
	case agentPicker
	/// New chat with this agent: Tap to ask.
	case newChat(WatchAgentChoice)
	/// Live mode: talking turn by turn in the chat that was open.
	case live
	/// The watch listening by itself, then tap to talk when the line is weak.
	case listening
}

/// A tap target that opens the system's dictation and keyboard, and hands back what was said. The
/// label is what the wearer sees; a transparent text field lies over it, so one tap anywhere on the
/// label starts dictating. Used where the watch can't listen by itself: tap to talk, replies, notes.
struct WatchDictate<Label: View>: View {
	let accessibility: String
	let send: @MainActor (String) -> Void
	@ViewBuilder let label: () -> Label
	@State private var draft = ""

	var body: some View {
		label()
			.overlay {
				TextField("", text: $draft)
					.opacity(0.02)
					.accessibilityLabel(accessibility)
					.onSubmit {
						let text = draft
						draft = ""
						send(text)
					}
			}
	}
}

/// Home: the Chief of Staff one tap away by voice, and what waits on the wearer one tap away under it.
struct WatchAskHome: View {
	let store: ForYouStore?
	let watch: MaskinWatchStore
	/// The mic was tapped: the watch starts listening by itself.
	let listen: @MainActor () -> Void

	private var count: Int {
		if let store, !store.entries.isEmpty { return store.needsCount }
		return watch.needsCount
	}

	var body: some View {
		VStack(spacing: MaskinSpace.s3) {
			Text("Chief of Staff").font(WatchType.caption()).foregroundStyle(MaskinColor.ink4)
			Button(action: listen) { WatchMicGlyph(size: WatchMetrics.mic) }
				.buttonStyle(.plain)
				.accessibilityLabel("Ask Chief of Staff")
			Text("Ask anything").font(WatchType.action()).foregroundStyle(MaskinColor.ink)
			NavigationLink(value: WatchRoute.decisions) {
				Text(WatchConversation.pill(count: count))
					.font(WatchType.row()).foregroundStyle(MaskinColor.ink)
					.frame(maxWidth: .infinity, minHeight: WatchMetrics.target)
					.background(MaskinSurface.fillStrong, in: Capsule())
					.contentShape(Capsule())
			}
			.buttonStyle(.plain)
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.padding(.horizontal, MaskinSpace.s1)
	}
}

/// The microphone button: an inverse circle with a capsule for a glyph.
struct WatchMicGlyph: View {
	let size: CGFloat

	var body: some View {
		Circle()
			.fill(MaskinSurface.inverse)
			.frame(width: size, height: size)
			.overlay {
				Capsule()
					.fill(MaskinSurface.onInverse)
					.frame(width: WatchMetrics.micGlyph.width, height: WatchMetrics.micGlyph.height)
			}
			.contentShape(Circle())
	}
}

/// Live listening: the watch hears the question by itself and sends it on a pause or Done. When the
/// server can't be reached it becomes tap to talk, where the system's dictation does the listening.
struct WatchListeningScreen: View {
	let listening: WatchListeningStore
	let ask: @MainActor (String) -> Void
	@Environment(\.dismiss) private var dismiss

	var body: some View {
		Group {
			switch listening.phase {
			case .idle:
				Color.clear
			case .listening:
				listeningBody
			case .sending:
				WatchSpinner().frame(maxWidth: .infinity, maxHeight: .infinity)
			case .tapToTalk(let reason):
				tapToTalkBody(reason)
			}
		}
		.containerBackground(for: .navigation) { WatchBackdrop() }
		.navigationBarBackButtonHidden(true)
		.onChange(of: listening.phase) { _, phase in
			if phase == .idle { dismiss() }
		}
	}

	private var listeningBody: some View {
		VStack(spacing: MaskinSpace.gapLoose) {
			Text("LISTENING").font(WatchType.microMono()).tracking(0.8).foregroundStyle(MaskinColor.sigHi)
			ScrollView {
				Text(listening.text.isEmpty ? "Say your question" : listening.text)
					.font(WatchType.question()).foregroundStyle(MaskinColor.ink)
					.multilineTextAlignment(.center).frame(maxWidth: .infinity)
			}
			Button { listening.done() } label: {
				WatchCapsule(title: "Done", prominent: true, font: WatchType.action())
			}
			.buttonStyle(.plain)
			WatchQuietButton(title: "Cancel") { listening.cancel() }
		}
		.padding(.horizontal, MaskinSpace.s1)
	}

	private func tapToTalkBody(_ reason: WatchListeningStore.Reason) -> some View {
		VStack(spacing: MaskinSpace.gapLoose) {
			Text("TAP TO TALK").font(WatchType.microMono()).tracking(0.8).foregroundStyle(MaskinColor.ink4)
			WatchDictate(accessibility: "Ask Chief of Staff", send: ask) {
				WatchMicGlyph(size: WatchMetrics.mic)
			}
			Text(reason == .noSpeech ? "Didn't hear anything. Tap to talk instead." : "Tap to start. Tap again, or pause, to send.")
				.font(WatchType.caption()).foregroundStyle(MaskinColor.ink3).multilineTextAlignment(.center)
			WatchQuietButton(title: "Cancel") { listening.cancel() }
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.padding(.horizontal, MaskinSpace.s1)
	}
}

/// The conversation, whichever turn it is on: thinking, the answer, or a problem.
struct WatchConversationScreen: View {
	let conversation: WatchConversationStore
	/// Live was tapped. Nil where Live is not offered; the button also needs `WatchLive.isOn`.
	var live: (@MainActor () -> Void)?
	/// True for an answer Live speaks or has already spoken: this screen then shows it as text and
	/// says nothing, so one answer is never read twice and the answer-spoken event fires once.
	var isQuiet: @MainActor (String) -> Bool = { _ in false }
	@Environment(\.dismiss) private var dismiss

	var body: some View {
		Group {
			switch conversation.phase {
			case .idle:
				// Done was tapped: the screen is on its way out.
				Color.clear
			case .thinking:
				WatchThinking(conversation: conversation)
			case .answered:
				if let answer = conversation.answer {
					WatchAnswer(conversation: conversation, answer: answer, live: live, isQuiet: isQuiet)
				}
			case .failed(let message):
				WatchWeakSignal(message: message, conversation: conversation)
			}
		}
		.containerBackground(for: .navigation) { WatchBackdrop() }
		.navigationBarBackButtonHidden(conversation.phase == .thinking)
		.onChange(of: conversation.phase) { _, phase in
			if phase == .idle { dismiss() }
		}
	}
}

/// Three dots while the Chief of Staff works, and what was asked underneath.
private struct WatchThinking: View {
	let conversation: WatchConversationStore
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	@State private var lit = false

	var body: some View {
		VStack(spacing: MaskinSpace.gapLoose) {
			HStack(spacing: MaskinSpace.gapDefault) {
				ForEach(0..<3, id: \.self) { index in
					Circle()
						.fill(MaskinColor.sigHi)
						.frame(width: WatchMetrics.dot, height: WatchMetrics.dot)
						.opacity(reduceMotion ? 1 : (lit ? 1 : 0.25))
						.animation(
							reduceMotion
								? nil : .easeInOut(duration: 1).repeatForever().delay(Double(index) * 0.2),
							value: lit)
				}
			}
			.accessibilityHidden(true)
			Text(conversation.isWaitingToSend ? "QUEUED" : "THINKING")
				.font(WatchType.microMono()).tracking(0.8)
				.foregroundStyle(MaskinColor.ink4)
			Text(conversation.heard)
				.font(WatchType.caption()).foregroundStyle(MaskinColor.ink3)
				.multilineTextAlignment(.center).lineLimit(3)
			if conversation.isWaitingToSend {
				Text("Sends when you're back.").font(WatchType.caption()).foregroundStyle(MaskinColor.sigHi)
			}
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.onAppear { lit = true }
	}
}

/// What the Chief of Staff said. Spoken on the speaker when the question was spoken (the Spoken
/// answers setting from the iPhone decides), and always readable. Stop is the first control while
/// it speaks. A muted watch shows the text with "Muted · text only".
private struct WatchAnswer: View {
	let conversation: WatchConversationStore
	let answer: ChatMessage
	let live: (@MainActor () -> Void)?
	let isQuiet: @MainActor (String) -> Bool
	@State private var speaker: BriefingSpeaker
	@State private var muted = false
	@State private var voice = WatchAnswerVoice.text
	@State private var reported = false
	/// When sound started, so Stop can say how long the answer had been speaking.
	@State private var speechStartedAt: Date?

	init(
		conversation: WatchConversationStore, answer: ChatMessage, live: (@MainActor () -> Void)?,
		isQuiet: @escaping @MainActor (String) -> Bool
	) {
		self.conversation = conversation
		self.answer = answer
		self.live = live
		self.isQuiet = isQuiet
		// Read aloud and Now Playing carry the name of whoever answered, not always the Chief of Staff.
		_speaker = State(initialValue: BriefingSpeaker(title: conversation.agentName))
	}

	private var text: String { WatchBriefingText.plain(answer.content) }

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: MaskinSpace.s5) {
				if speaker.isSpeaking { stopButton }
				HStack(spacing: MaskinSpace.gapDefault) {
					WatchTile(name: conversation.agentName)
					Text(conversation.agentName).font(WatchType.name()).foregroundStyle(MaskinColor.ink).lineLimit(1)
				}
				Text(label)
					.font(WatchType.microMono()).tracking(0.8)
					.foregroundStyle(MaskinColor.sigHi)
				Text(text).font(WatchType.body()).foregroundStyle(MaskinColor.ink)
				controls
			}
			.frame(maxWidth: .infinity, alignment: .leading)
			.padding(.horizontal, MaskinSpace.s1)
		}
		.task(id: answer.id) {
			muted = false
			reported = false
			speechStartedAt = nil
			// Live owns this answer: it speaks it (or did), so this screen stays silent.
			if isQuiet(answer.id) {
				voice = .text
				return
			}
			let setting = SpokenAnswersSetting.stored()
			voice = WatchAnswerVoice.decide(
				setting: setting, questionWasSpoken: conversation.askedBySpeech,
				muted: BriefingSpeaker.outputIsMuted)
			if voice == .speak { speaker.speak(WatchSpokenAnswer.text(from: answer.content)) }
		}
		// The event fires when sound starts, not when speech was asked for.
		.onChange(of: speaker.phase) { _, phase in
			guard phase == .speaking, voice == .speak, !reported else { return }
			reported = true
			speechStartedAt = Date()
			WatchEvents.sink.record(
				WatchAnswerSpokenEvent(
					setting: SpokenAnswersSetting.stored(),
					spoken: WatchSpokenAnswer.text(from: answer.content), answer: answer.content))
		}
		.onDisappear { speaker.stop() }
	}

	private var label: String {
		if let text = voice.label, !speaker.isSpeaking, voice != .speak { return text }
		return WatchConversation.stateLabel(speaking: speaker.isSpeaking, muted: muted, speechAllowed: true)
	}

	private var stopButton: some View {
		Button {
			if let speechStartedAt {
				WatchEvents.sink.record(WatchAnswerStoppedEvent(speechStartedAt: speechStartedAt))
			}
			speaker.stop()
			muted = true
		} label: {
			WatchCapsule(title: "Stop", prominent: true, font: WatchType.action())
		}
		.buttonStyle(.plain)
		.accessibilityLabel("Stop speaking")
	}

	@ViewBuilder
	private var controls: some View {
		WatchDictate(
			accessibility: "Reply to \(conversation.agentName)",
			send: { conversation.ask($0, bySpeech: true) }
		) {
			WatchCapsule(title: "Reply", prominent: !speaker.isSpeaking, font: WatchType.action())
		}
		if WatchLive.isOn, let live, !speaker.isSpeaking {
			Button(action: live) { WatchCapsule(title: "Live") }.buttonStyle(.plain)
		}
		if !speaker.isSpeaking {
			Button {
				muted = false
				speaker.speak(text)
			} label: {
				WatchCapsule(title: muted ? "Resume" : "Read aloud")
			}
			.buttonStyle(.plain)
		}
		if WatchConversation.asksQuestion(answer.content) {
			NavigationLink {
				WatchQuickReplies(question: text, conversation: conversation)
			} label: { WatchCapsule(title: "Quick replies") }
				.buttonStyle(.plain)
		}
		WatchQuietButton(title: "Done") { conversation.reset() }
	}
}

/// One-tap answers to a question the Chief of Staff asked, and Dictate for anything else.
private struct WatchQuickReplies: View {
	let question: String
	let conversation: WatchConversationStore
	@Environment(\.dismiss) private var dismiss

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: MaskinSpace.gapDefault) {
				Text(question).font(WatchType.caption()).foregroundStyle(MaskinColor.ink3).lineLimit(3)
				LazyVGrid(
					columns: [GridItem(.flexible(), spacing: MaskinSpace.gapDefault), GridItem(.flexible())],
					spacing: MaskinSpace.gapDefault
				) {
					ForEach(Array(WatchChat.quickReplies.enumerated()), id: \.offset) { index, reply in
						Button {
							conversation.ask(reply)
							dismiss()
						} label: { WatchCapsule(title: reply, prominent: index == 0, font: WatchType.row()) }
							.buttonStyle(.plain)
					}
				}
				WatchDictate(
					accessibility: "Dictate a reply",
					send: { text in
						conversation.ask(text, bySpeech: true)
						dismiss()
					}
				) { WatchCapsule(title: "Dictate") }
			}
			.padding(.horizontal, MaskinSpace.s1)
		}
		.containerBackground(for: .navigation) { WatchBackdrop() }
	}
}

/// The agent couldn't be reached or didn't answer in time.
private struct WatchWeakSignal: View {
	let message: String
	let conversation: WatchConversationStore

	var body: some View {
		VStack(spacing: MaskinSpace.gapDefault) {
			Text("!")
				.font(WatchType.action()).foregroundStyle(MaskinColor.ink3)
				.frame(width: WatchMetrics.alert, height: WatchMetrics.alert)
				.overlay(Circle().strokeBorder(MaskinColor.ink4, lineWidth: WatchMetrics.ringStroke))
				.accessibilityHidden(true)
			Text("Couldn't answer").font(WatchType.question()).foregroundStyle(MaskinColor.ink)
			Text(message).font(WatchType.caption()).foregroundStyle(MaskinColor.ink3).multilineTextAlignment(.center)
			if !conversation.heard.isEmpty {
				Button { conversation.ask(conversation.heard, bySpeech: conversation.askedBySpeech) } label: { WatchCapsule(title: "Try again", prominent: true) }
					.buttonStyle(.plain)
			} else {
				// An opened chat the agent has not answered yet: nothing to retry, but a reply still goes in.
				WatchDictate(accessibility: "Reply to \(conversation.agentName)", send: { conversation.ask($0, bySpeech: true) }) {
					WatchCapsule(title: "Reply", prominent: true, font: WatchType.action())
				}
			}
			WatchQuietButton(title: "Done") { conversation.reset() }
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.padding(.horizontal, MaskinSpace.s1)
	}
}
