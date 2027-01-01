import Foundation

/// How one question of a card ended, for the answered row: what was picked,
/// what was typed instead, that it was closed with the X, or that it was closed with no answer at all
/// (the agent stopped waiting). Nothing for a question the answer does not cover, which the card
/// leaves out.
public enum AnsweredOutcome: Equatable, Sendable {
	case picked([String])
	case typed(String)
	case dismissed
	/// Withdrawn, expired or moved on: no answer was given and none is needed.
	case noLongerNeeded

	/// The outcome of the question at `offset` in its card. Picks are matched by header. Typed words
	/// and a dismissal belong to the card as a whole, so only the first question carries them.
	public static func resolve(
		question: ChatQuestionItem, offset: Int, answers: [ChatQuestionAnswer.Answer],
		note: ChatQuestionState.Note?
	) -> AnsweredOutcome? {
		let picks = answers.first { $0.header == question.header }?.selected.filter { !$0.isEmpty } ?? []
		if !picks.isEmpty { return .picked(picks) }
		guard offset == 0, let text = note?.text, !text.isEmpty else { return nil }
		return text == ChatQuestionAnswer.dismissedPick ? .dismissed : .typed(text)
	}
}

/// The time on an answered row: the clock time today, "22 Nov, 14:03" on any other day.
public enum AnsweredTime {
	public static func text(_ date: Date, now: Date = Date(), calendar: Calendar = .current, locale: Locale = UIFormat.locale)
		-> String
	{
		var clock = Date.FormatStyle(date: .omitted, time: .shortened)
		clock.calendar = calendar
		clock.timeZone = calendar.timeZone
		clock.locale = locale
		if calendar.isDate(date, inSameDayAs: now) { return date.formatted(clock) }
		var other = Date.FormatStyle().day().month(.abbreviated).hour().minute()
		other.calendar = calendar
		other.timeZone = calendar.timeZone
		other.locale = locale
		return date.formatted(other)
	}
}
