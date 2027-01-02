import Foundation

/// A product event the watch reports. Counts, ids and categories only: never a question, an
/// answer, a chat title or an agent's name. Names and property keys are the ones in the Product
/// tracking plan and on the server's watch allowlist (`WATCH_EVENT_PROPERTIES`); a new one is
/// added in both places together.
public protocol WatchTrackedEvent: Sendable {
	static var name: String { get }
	var properties: AnalyticsProperties { get }
}

extension WatchTrackedEvent {
	public var name: String { Self.name }
}

/// Where an answer was read aloud: the answer screen, or Live mode.
public enum WatchAnswerSource: String, Sendable, Equatable {
	case answer
	case live
}

/// An answer starts being spoken. The event is sent when sound starts, not when speech was asked
/// for, so a muted or failed start is not counted.
public struct WatchAnswerSpokenEvent: WatchTrackedEvent, Equatable {
	public static let name = "watch_answer_spoken"

	public let setting: SpokenAnswersSetting
	/// Words read aloud, from the short version.
	public let spokenWords: Int
	/// Words in the whole answer, so a cut answer can be told from a whole one.
	public let answerWords: Int
	public let source: WatchAnswerSource

	public init(
		setting: SpokenAnswersSetting, spoken: String, answer: String, source: WatchAnswerSource = .answer
	) {
		self.setting = setting
		self.source = source
		spokenWords = spoken.split(whereSeparator: \.isWhitespace).count
		answerWords = SpeakableText.from(markdown: answer).split(whereSeparator: \.isWhitespace).count
	}

	public var properties: AnalyticsProperties {
		[
			"setting": .string(setting.rawValue), "spoken_words": .int(spokenWords),
			"answer_words": .int(answerWords), "source": .string(source.rawValue),
		]
	}
}

/// Stop was pressed while an answer was being read. `msSinceSpeechStart` is what the one-week
/// check reads: fewer than 20 percent of spoken answers stopped within 2 seconds.
public struct WatchAnswerStoppedEvent: WatchTrackedEvent, Equatable {
	public static let name = "watch_answer_stopped"

	public let source: WatchAnswerSource
	public let msSinceSpeechStart: Int

	public init(source: WatchAnswerSource = .answer, speechStartedAt: Date, stoppedAt: Date = Date()) {
		self.source = source
		msSinceSpeechStart = max(0, Int((stoppedAt.timeIntervalSince(speechStartedAt) * 1000).rounded()))
	}

	public var properties: AnalyticsProperties {
		["source": .string(source.rawValue), "ms_since_speech_start": .int(msSinceSpeechStart)]
	}
}

/// An earlier chat was opened from the Chats list. The chat's id only.
public struct WatchChatOpenedEvent: WatchTrackedEvent, Equatable {
	public static let name = "watch_chat_opened"

	public let chatID: String

	public init(chatID: String) { self.chatID = chatID }

	public var properties: AnalyticsProperties { ["entity_id": .string(chatID)] }
}

/// A new chat was started with an agent, and the server has it. The chat's id only.
public struct WatchChatStartedEvent: WatchTrackedEvent, Equatable {
	public static let name = "watch_chat_started"

	public let chatID: String

	public init(chatID: String) { self.chatID = chatID }

	public var properties: AnalyticsProperties { ["entity_id": .string(chatID)] }
}

/// A Live turn finished: the answer came in. `turn` counts the turns of this Live conversation
/// from 1, and `spoken` is false when the watch was muted and the answer stayed text.
public struct WatchLiveTurnCompletedEvent: WatchTrackedEvent, Equatable {
	public static let name = "watch_live_turn_completed"

	public let turn: Int
	public let spoken: Bool

	public init(turn: Int, spoken: Bool) {
		self.turn = turn
		self.spoken = spoken
	}

	public var properties: AnalyticsProperties { ["turn": .int(turn), "spoken": .bool(spoken)] }
}

/// Where the watch reports product events. The real sink sends them through `Analytics` to the
/// watch route; until the app sets it up, and in debug builds, the default does nothing.
@MainActor
public protocol WatchEventSink: AnyObject {
	func record(_ event: any WatchTrackedEvent)
}

@MainActor
public final class NoWatchEvents: WatchEventSink {
	public init() {}
	public func record(_ event: any WatchTrackedEvent) {}
}

/// The watch's current sink, swapped for the real one when the watch app starts.
public enum WatchEvents {
	@MainActor public static var sink: any WatchEventSink = NoWatchEvents()
}

/// The real sink: hands each event to the watch's `Analytics`, which sends only when the person
/// has agreed on the phone and the workspace shares usage, then sends what is queued at once. The
/// watch is in the wearer's hand for moments at a time, so waiting for a full queue would lose events.
@MainActor
public final class WatchAnalyticsSink: WatchEventSink {
	private let analytics: Analytics

	public init(analytics: Analytics) { self.analytics = analytics }

	public func record(_ event: any WatchTrackedEvent) {
		analytics.track(event.name, event.properties)
		analytics.flush()
	}
}

extension AnalyticsConsent {
	/// Where the phone's answer travels in the phone-to-watch application context.
	public static let contextKey = "analyticsConsent"

	public var context: [String: Any] { [Self.contextKey: rawValue] }

	/// The answer in a received context, nil when the phone did not send one.
	public init?(context: [String: Any]) {
		guard let raw = context[Self.contextKey] as? String, let value = AnalyticsConsent(rawValue: raw)
		else { return nil }
		self = value
	}
}
