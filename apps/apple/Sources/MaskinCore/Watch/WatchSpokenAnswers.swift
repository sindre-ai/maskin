import Foundation

/// The Spoken answers setting. It is chosen on the iPhone (Account menu > Native surfaces > Watch)
/// and the watch follows it: the wrist has no Settings screen.
public enum SpokenAnswersSetting: String, CaseIterable, Sendable, Equatable, Identifiable {
	/// A question asked by voice gets a spoken answer; typed or tapped ones stay text.
	case whenISpoke = "when_i_spoke"
	case always
	case off

	public var id: String { rawValue }

	/// What nobody has chosen yet, and what the watch uses until the phone has sent a value.
	public static let standard = SpokenAnswersSetting.whenISpoke

	/// The phone's stored choice.
	public static let defaultsKey = "watch.spoken_answers"
	/// Where the choice travels in the phone-to-watch application context.
	public static let contextKey = "spokenAnswers"

	public var title: String {
		switch self {
		case .whenISpoke: "When I spoke"
		case .always: "Always"
		case .off: "Off"
		}
	}

	public static func stored(in defaults: UserDefaults = .standard) -> SpokenAnswersSetting {
		defaults.string(forKey: defaultsKey).flatMap(SpokenAnswersSetting.init(rawValue:)) ?? standard
	}

	/// Posted on the phone when the choice changes, so the app can send it to the watch.
	public static let didChange = Notification.Name("io.maskin.watch.spokenAnswersChanged")

	public func store(in defaults: UserDefaults = .standard, notify: Bool = true) {
		defaults.set(rawValue, forKey: Self.defaultsKey)
		if notify { NotificationCenter.default.post(name: Self.didChange, object: nil) }
	}

	/// The setting as the phone sends it to the watch.
	public var context: [String: Any] { [Self.contextKey: rawValue] }

	/// The setting in a received context, nil when the phone did not send one.
	public init?(context: [String: Any]) {
		guard let raw = context[Self.contextKey] as? String, let value = SpokenAnswersSetting(rawValue: raw)
		else { return nil }
		self = value
	}
}

/// What the watch does with an answer when it arrives.
public enum WatchAnswerVoice: Equatable, Sendable {
	/// Read the short version aloud on the speaker.
	case speak
	/// Show text only: the setting or the way the question was asked says so.
	case text
	/// Would have been spoken, but the watch is muted: show text with "Muted · text only".
	case mutedText

	/// - Parameters:
	///   - setting: the Spoken answers choice from the iPhone.
	///   - questionWasSpoken: the question was said out loud (listening or dictation), not tapped.
	///   - muted: the watch is silenced, so nothing may come out of the speaker.
	public static func decide(
		setting: SpokenAnswersSetting, questionWasSpoken: Bool, muted: Bool
	) -> WatchAnswerVoice {
		let wantsSpeech =
			switch setting {
			case .off: false
			case .always: true
			case .whenISpoke: questionWasSpoken
			}
		guard wantsSpeech else { return .text }
		return muted ? .mutedText : .speak
	}

	/// The label over the answer.
	public var label: String? {
		switch self {
		case .speak: nil
		case .text: "TEXT ONLY"
		case .mutedText: "MUTED · TEXT ONLY"
		}
	}
}

/// The short version of an answer that is read aloud: the first 35 words, cut by rule, never by a
/// model. The full text stays on screen.
public enum WatchSpokenAnswer {
	public static let wordLimit = 35
	public static let pointer = "Full answer on screen."

	public static func text(from markdown: String) -> String {
		let plain = SpeakableText.from(markdown: markdown)
		let words = plain.split(whereSeparator: \.isWhitespace)
		guard !words.isEmpty else { return "" }
		if words.count <= wordLimit { return plain.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
		let lead = words.prefix(wordLimit).joined(separator: " ")
		// Stop at the last full sentence inside the limit, so speech does not end mid-thought.
		if let end = lead.lastIndex(where: { ".?!".contains($0) }) {
			return "\(lead[...end]) \(pointer)"
		}
		return "\(lead)… \(pointer)"
	}
}

/// The product event for an answer that starts being spoken. Counts and ids only, never the
/// question or the answer. Property names follow the Product tracking plan; `surface` is `watch`.
public struct WatchAnswerSpokenEvent: Equatable, Sendable {
	public static let name = "watch_answer_spoken"

	public let setting: SpokenAnswersSetting
	/// Words read aloud, from the short version.
	public let spokenWords: Int
	/// Words in the whole answer, so a cut answer can be told from a whole one.
	public let answerWords: Int

	public init(setting: SpokenAnswersSetting, spoken: String, answer: String) {
		self.setting = setting
		spokenWords = spoken.split(whereSeparator: \.isWhitespace).count
		answerWords = SpeakableText.from(markdown: answer).split(whereSeparator: \.isWhitespace).count
	}

	public var properties: AnalyticsProperties {
		[
			"setting": .string(setting.rawValue), "spoken_words": .int(spokenWords),
			"answer_words": .int(answerWords),
		]
	}
}

/// Where the watch reports product events. The real sink needs an analytics route from the watch
/// (consent, surface `watch`); until that exists the default does nothing.
@MainActor
public protocol WatchEventSink: AnyObject {
	func record(_ event: WatchAnswerSpokenEvent)
}

@MainActor
public final class NoWatchEvents: WatchEventSink {
	public init() {}
	public func record(_ event: WatchAnswerSpokenEvent) {}
}

/// The watch's current sink. Swapped for a real one when the watch has an analytics route.
public enum WatchEvents {
	@MainActor public static var sink: any WatchEventSink = NoWatchEvents()
}
