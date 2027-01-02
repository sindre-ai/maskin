import Foundation
import Testing

@testable import MaskinCore

@Suite("Watch spoken answers")
struct WatchSpokenAnswersTests {
	@Test("a spoken question gets a spoken answer; a typed or tapped one stays text")
	func whenISpoke() {
		#expect(WatchAnswerVoice.decide(setting: .whenISpoke, questionWasSpoken: true, muted: false) == .speak)
		#expect(WatchAnswerVoice.decide(setting: .whenISpoke, questionWasSpoken: false, muted: false) == .text)
	}

	@Test("Always speaks every answer, Off speaks none")
	func alwaysAndOff() {
		#expect(WatchAnswerVoice.decide(setting: .always, questionWasSpoken: false, muted: false) == .speak)
		#expect(WatchAnswerVoice.decide(setting: .off, questionWasSpoken: true, muted: false) == .text)
	}

	@Test("a muted watch shows text, with the muted line only when it would have spoken")
	func muted() {
		#expect(WatchAnswerVoice.decide(setting: .whenISpoke, questionWasSpoken: true, muted: true) == .mutedText)
		#expect(WatchAnswerVoice.mutedText.label == "MUTED · TEXT ONLY")
		#expect(WatchAnswerVoice.decide(setting: .whenISpoke, questionWasSpoken: false, muted: true) == .text)
		#expect(WatchAnswerVoice.decide(setting: .off, questionWasSpoken: true, muted: true) == .text)
		#expect(WatchAnswerVoice.text.label == nil)
	}

	@Test("a short answer is read whole")
	func shortAnswer() {
		#expect(WatchSpokenAnswer.text(from: "The **retry job** is slow.") == "The retry job is slow.")
	}

	@Test("a long answer is cut to 35 words at a sentence end and points at the screen")
	func longAnswer() {
		let sentence = "This sentence has exactly ten words in it, so count them."
		let markdown = Array(repeating: sentence, count: 6).joined(separator: " ")
		let spoken = WatchSpokenAnswer.text(from: markdown)
		#expect(spoken.hasSuffix(WatchSpokenAnswer.pointer))
		let body = spoken.replacingOccurrences(of: " " + WatchSpokenAnswer.pointer, with: "")
		#expect(body.split(whereSeparator: \.isWhitespace).count <= WatchSpokenAnswer.wordLimit)
		#expect(body.hasSuffix("."))
	}

	@Test("a long answer with no full stop is cut at 35 words")
	func noSentenceEnd() {
		let markdown = Array(repeating: "word", count: 60).joined(separator: " ")
		let spoken = WatchSpokenAnswer.text(from: markdown)
		#expect(spoken == Array(repeating: "word", count: 35).joined(separator: " ") + "… " + WatchSpokenAnswer.pointer)
	}

	@Test("nothing to say gives nothing to speak")
	func empty() {
		#expect(WatchSpokenAnswer.text(from: "") == "")
	}

	@Test("the setting defaults to When I spoke and survives the phone-to-watch context")
	func settingRoundTrip() {
		let defaults = UserDefaults(suiteName: "WatchSpokenAnswersTests")!
		defaults.removePersistentDomain(forName: "WatchSpokenAnswersTests")
		#expect(SpokenAnswersSetting.stored(in: defaults) == .whenISpoke)
		SpokenAnswersSetting.off.store(in: defaults, notify: false)
		#expect(SpokenAnswersSetting.stored(in: defaults) == .off)
		for setting in SpokenAnswersSetting.allCases {
			#expect(SpokenAnswersSetting(context: setting.context) == setting)
		}
		#expect(SpokenAnswersSetting(context: [:]) == nil)
		#expect(SpokenAnswersSetting(context: ["spokenAnswers": "loud"]) == nil)
	}

	@Test("the event carries counts and the setting, never text")
	func event() {
		let event = WatchAnswerSpokenEvent(
			setting: .whenISpoke, spoken: "Short answer here.", answer: "Short answer here. And a lot more.")
		#expect(WatchAnswerSpokenEvent.name == "watch_answer_spoken")
		#expect(event.properties["setting"] == .string("when_i_spoke"))
		#expect(event.properties["spoken_words"] == .int(3))
		#expect(event.properties["answer_words"] == .int(7))
		#expect(event.properties["source"] == .string("answer"))
		#expect(event.properties.count == 4)
	}
}
