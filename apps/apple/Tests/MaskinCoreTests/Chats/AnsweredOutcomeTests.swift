import Foundation
import Testing

@testable import MaskinCore

private let item = ChatQuestionItem(
	index: 0, header: "Env", question: "Which environment?", multiSelect: false,
	options: [.init(label: "Staging"), .init(label: "Prod")])

@Suite("AnsweredOutcome")
struct AnsweredOutcomeTests {
	@Test("a pick is the chosen labels")
	func picked() {
		let outcome = AnsweredOutcome.resolve(
			question: item, offset: 0, answers: [.init(header: "Env", selected: ["Prod"])], note: nil)
		#expect(outcome == .picked(["Prod"]))
	}

	@Test("typed words stand in for a pick on the first question")
	func typed() {
		let note = ChatQuestionState.Note(actorName: "Sam", date: nil, text: "Staging please")
		#expect(AnsweredOutcome.resolve(question: item, offset: 0, answers: [], note: note) == .typed("Staging please"))
		#expect(AnsweredOutcome.resolve(question: item, offset: 1, answers: [], note: note) == nil)
	}

	@Test("the X is a dismissal")
	func dismissed() {
		let note = ChatQuestionState.Note(actorName: "Sam", date: nil, text: ChatQuestionAnswer.dismissedPick)
		#expect(AnsweredOutcome.resolve(question: item, offset: 0, answers: [], note: note) == .dismissed)
	}

	@Test("a question the answer does not cover has no outcome")
	func uncovered() {
		let other = [ChatQuestionAnswer.Answer(header: "Other", selected: ["x"])]
		#expect(AnsweredOutcome.resolve(question: item, offset: 0, answers: other, note: nil) == nil)
	}

	@Test("the time is the clock today and carries the day on any other day")
	func time() {
		var calendar = Calendar(identifier: .gregorian)
		calendar.timeZone = TimeZone(identifier: "UTC") ?? .current
		let locale = Locale(identifier: "en_GB")
		let answered = Date(timeIntervalSince1970: 1_764_684_180)  // 2025-12-02 14:03 UTC
		let sameDay = answered.addingTimeInterval(3600)
		let nextDay = answered.addingTimeInterval(86_400)
		let today = AnsweredTime.text(answered, now: sameDay, calendar: calendar, locale: locale)
		let later = AnsweredTime.text(answered, now: nextDay, calendar: calendar, locale: locale)
		#expect(today == "14:03")
		#expect(later.contains("2 Dec"))
		#expect(later.contains("14:03"))
	}
}
