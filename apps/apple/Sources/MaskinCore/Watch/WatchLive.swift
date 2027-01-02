import Foundation
import Observation

/// Live mode: talk turn by turn in a chat. The wearer taps Live once, speaks, hears the answer, and
/// the microphone opens again by itself. Each turn is one ordinary request through the server's
/// transcription, so there is no streaming connection and Apple's 36 second cut-off on those does
/// not apply. Foreground only, never always-listening: it starts after a tap and stops the moment
/// the wrist goes down.
public enum WatchLive {
	/// Live ships switched off. It is switched on after the real-watch test (wrist down, Silent Mode,
	/// an incoming call) has passed, by changing this one line.
	public static let isOn = false

	/// How long a pause ends a turn. ASSUMED until the real-watch test.
	public static let silenceBeforeSend: Duration = .milliseconds(1500)
	/// The longest one turn goes on. ASSUMED until the real-watch test.
	public static let longestTurn: Duration = .seconds(20)
}

/// What the Live screen shows. Every state also shows the LIVE chip and End.
public enum WatchLiveState: Equatable, Sendable {
	/// The microphone is open.
	case listening
	/// The question is sent; the agent is working.
	case thinking
	/// The answer is being read aloud. Stop skips the rest and reopens the microphone.
	case speaking
	/// The watch is muted: the answer is text and the microphone waits for Tap to talk.
	case mutedText
	/// A turn with nothing heard: the microphone stopped. Tap to talk, or End.
	case didntHear
	/// The question is saved in the chat and still going out.
	case weakSignal
	/// The line is down: nothing reached Maskin. The question is saved in the chat. Try again, or End.
	case noSignal
	/// Live stopped by itself and never restarts by itself: the wearer taps to resume.
	case paused(Pause)
	/// End was tapped: the screen leaves and the chat holds every turn.
	case ended

	public enum Pause: Equatable, Sendable {
		/// The wrist went down.
		case wristDown
		/// Apple ended the audio (a call, Siri, another app).
		case audioStopped
	}
}

/// The turn-by-turn rules of Live, kept apart from the screen so they are testable. The screen
/// forwards what happens (the listening store changed, the conversation changed, speech ended, the
/// wrist went down) and reads `state`. The stores do the listening and the asking.
@MainActor
@Observable
public final class WatchLiveSession {
	public private(set) var state: WatchLiveState = .listening
	/// What was said in the turn now running or just finished.
	public private(set) var heard = ""
	/// The latest answer as plain text, for the screen.
	public private(set) var answerText = ""
	/// The short version that is read aloud (first 35 words, cut by rule).
	public private(set) var spokenText = ""
	/// Turns that got an answer, so one 5-turn conversation can be counted.
	public private(set) var turns = 0

	@ObservationIgnored private let listening: WatchListeningStore
	@ObservationIgnored private let conversation: WatchConversationStore
	@ObservationIgnored private let isMuted: @MainActor () -> Bool
	/// Where the turn-completed event goes. Nil means the watch's current sink.
	@ObservationIgnored private let events: (any WatchEventSink)?
	/// The id of the newest answer Live has taken in. The answer screen under Live stays quiet for it,
	/// so one answer is never read twice.
	@ObservationIgnored public private(set) var lastAnswerID: String?

	/// - Parameters:
	///   - listening: a listening store built with `WatchLive.silenceBeforeSend` and
	///     `WatchLive.longestTurn`. This session takes over its `deliver`.
	///   - conversation: the chat Live talks in.
	///   - isMuted: whether the watch is silenced right now.
	public init(
		listening: WatchListeningStore, conversation: WatchConversationStore,
		isMuted: @escaping @MainActor () -> Bool, events: (any WatchEventSink)? = nil
	) {
		self.events = events
		self.listening = listening
		self.conversation = conversation
		self.isMuted = isMuted
		listening.deliver = { [weak self] text in self?.delivered(text) }
	}

	/// Live was tapped: the first turn starts.
	public func start() {
		lastAnswerID = conversation.answer?.id
		openMicrophone()
	}

	/// Tap to talk, from Didn't hear you, Muted, or Try again.
	public func tapToTalk() {
		switch state {
		case .didntHear, .mutedText, .noSignal: openMicrophone()
		default: break
		}
	}

	/// Stop while speaking: skip the rest and reopen the microphone.
	public func skip() {
		guard state == .speaking else { return }
		openMicrophone()
	}

	/// The speech ended (or failed to start): the microphone reopens by itself.
	public func speechEnded() {
		guard state == .speaking else { return }
		openMicrophone()
	}

	/// The wrist went down: microphone and speech stop. It never restarts by itself.
	public func wristDown() { pause(.wristDown) }

	/// Apple ended the audio. It never restarts by itself.
	public func audioStopped() { pause(.audioStopped) }

	/// Tap to resume, after a pause.
	public func resume() {
		guard case .paused = state else { return }
		openMicrophone()
	}

	/// End: everything stops and the screen leaves. The turns are already in the chat.
	public func end() {
		listening.cancel()
		state = .ended
	}

	/// The listening store changed phase: a turn that heard nothing, or lost the line.
	public func listeningChanged(_ phase: WatchListeningStore.Phase) {
		guard state == .listening, case .tapToTalk(let reason) = phase else { return }
		listening.cancel()
		switch reason {
		case .noSpeech: state = .didntHear
		case .weakSignal, .microphone, .unavailable: state = .noSignal
		}
	}

	/// The conversation changed: the question is going out, the answer arrived, or it failed.
	public func conversationChanged(
		phase: WatchConversationStore.Phase, answer: ChatMessage?, waitingToSend: Bool
	) {
		switch state {
		case .thinking, .weakSignal:
			switch phase {
			case .thinking:
				state = waitingToSend ? .weakSignal : .thinking
			case .answered:
				if let answer { answered(answer) }
			case .failed:
				state = .noSignal
			case .idle:
				break
			}
		case .paused:
			// The answer still lands in the chat; Live stays paused and says nothing aloud.
			if case .answered = phase, let answer { remember(answer) }
		default:
			break
		}
	}

	private func delivered(_ text: String) {
		guard state == .listening else { return }
		heard = text
		state = .thinking
		conversation.ask(text, bySpeech: true)
	}

	private func answered(_ answer: ChatMessage) {
		guard answer.id != lastAnswerID else { return }
		remember(answer)
		turns += 1
		let muted = isMuted()
		state = muted ? .mutedText : .speaking
		(events ?? WatchEvents.sink).record(WatchLiveTurnCompletedEvent(turn: turns, spoken: !muted))
	}

	private func remember(_ answer: ChatMessage) {
		lastAnswerID = answer.id
		answerText = WatchBriefingText.plain(answer.content)
		spokenText = WatchSpokenAnswer.text(from: answer.content)
	}

	private func openMicrophone() {
		state = .listening
		listening.begin()
	}

	private func pause(_ reason: WatchLiveState.Pause) {
		switch state {
		case .ended, .paused: return
		default: break
		}
		listening.cancel()
		state = .paused(reason)
	}
}
