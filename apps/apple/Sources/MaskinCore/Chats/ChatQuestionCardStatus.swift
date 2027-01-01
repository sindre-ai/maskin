import Foundation

/// What this device knows about one question card beyond what the chat rows say: a send in flight,
/// a send that failed for real, and a tap the server refused because the card was already closed.
/// Kept in memory only, so a closed-by-refusal card is read from the chat again after a reload.
public struct ChatQuestionCardStatus: Sendable, Equatable {
	/// Send answer was tapped and has not come back yet.
	public var sending = false
	/// A real failure (no connection, server error): the card stays open with the pick and a
	/// warning line, and Send answer reads Try again.
	public var failure: String?
	/// The server refused the tap because the card is closed and the chat shows no answer for it:
	/// the agent that asked stopped waiting, so the card becomes the No longer needed row.
	public var closedWithoutAnswer = false
	/// One quiet line under the closed row after a refused tap. Not an error.
	public var refusal: String?

	public static let none = ChatQuestionCardStatus()

	public init(
		sending: Bool = false, failure: String? = nil, closedWithoutAnswer: Bool = false, refusal: String? = nil
	) {
		self.sending = sending
		self.failure = failure
		self.closedWithoutAnswer = closedWithoutAnswer
		self.refusal = refusal
	}

	/// The line after a refused tap on a card somebody answered first.
	public static func answeredFirst(by note: ChatQuestionState.Note?) -> String {
		if note?.byViewer == true { return L10n.tr("You already answered this.") }
		let name = note?.actorName ?? ""
		return L10n.tr(
			"{{name}} already answered. Your pick wasn't sent.", ["name": name.isEmpty ? L10n.tr("Someone") : name])
	}

	/// The line after a refused tap on a card closed with no answer.
	public static var noLongerNeededRefusal: String { L10n.tr("No longer needed. Your pick wasn't sent.") }

	/// The warning for a send that failed: no connection, or the server said no.
	public static func failureText(for error: any Error) -> String {
		(error as? ChatsError)?.status == nil
			? L10n.tr("Couldn't send. Check your connection.") : L10n.tr("Couldn't send. Try again.")
	}
}
