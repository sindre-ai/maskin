import Foundation

/// What the draft card in a chat says for one kind of message: the words on its Send button and its
/// states, and the rows of the frame around the text. Plain values, so every word and rule is tested
/// without a view. The web card uses the same words and rows.
///
/// The text is plain for every channel, as it is sent: no provider delivers formatting today.
public struct DraftCardChannel: Equatable, Sendable {
	public enum Kind: Equatable, Sendable {
		case email, linkedinMessage, linkedinPost, slack, other
	}

	/// One line of the frame: "To", "From", "Subject".
	public struct Row: Equatable, Sendable, Identifiable {
		public var label: String
		public var value: String
		/// A missing recipient reads in the error colour.
		public var isError: Bool

		public var id: String { label }

		public init(label: String, value: String, isError: Bool = false) {
			self.label = label
			self.value = value
			self.isError = isError
		}
	}

	public let kind: Kind
	/// The agent that wrote the draft: the "As" of a Slack message, and who to ask when a recipient is missing.
	public let agentName: String?
	private let preview: ObjectPreview

	public init(preview: ObjectPreview, agentName: String? = nil) {
		self.preview = preview
		self.agentName = agentName?.trimmed.nonEmpty
		switch preview.kind {
		case "email": kind = .email
		case "linkedin_message", "linkedin_connection_request": kind = .linkedinMessage
		case "linkedin_post": kind = .linkedinPost
		case "slack_message": kind = .slack
		default: kind = .other
		}
	}

	/// A draft longer than this many lines is cut, with Show all under it.
	public static let previewLineLimit = 12

	// MARK: Words

	/// The primary button: it names the action.
	public var sendLabel: String {
		switch kind {
		case .email: "Send email"
		case .linkedinPost: "Post to LinkedIn"
		case .linkedinMessage, .slack: "Send message"
		case .other: "Send"
		}
	}

	public static let sendingLabel = "Sending"
	public static let tryAgainLabel = "Try again"
	public static let skippedLine = "Skipped. Nothing was sent."
	public static let noRecipientValue = "No recipient"

	/// The line once it has gone: "Sent to Mette Holm". The server keeps no send time the app reads,
	/// so no time is shown.
	public var sentLine: String {
		switch kind {
		case .linkedinPost: "Posted to your LinkedIn profile"
		case .linkedinMessage: recipientName.map { "Sent to \($0) on LinkedIn" } ?? "Sent on LinkedIn"
		case .email, .slack, .other: recipientName.map { "Sent to \($0)" } ?? "Sent"
		}
	}

	/// Under the frame while Send is off for want of a recipient.
	public var noRecipientLine: String {
		"Add a recipient to send. Ask \(agentName ?? "the agent") in the chat."
	}

	/// Why Send is off for want of something in the draft itself; nil when nothing is missing. The
	/// card does not edit the subject, so a missing one is for the agent to add.
	public func blockedLine(body: String, subject: String?) -> String? {
		if body.trimmed.isEmpty { return "Add some text to send." }
		if kind == .email, (subject ?? "").trimmed.isEmpty {
			return "Add a subject to send. Ask \(agentName ?? "the agent") in the chat."
		}
		return nil
	}

	/// The red line after a failed send. The text the reader typed stays in the card.
	public static func failureLine(_ reason: String, keptChanges: Bool) -> String {
		let cleaned = reason.trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "."))
		let head = cleaned.isEmpty ? "Could not send." : "Could not send: \(cleaned)."
		return head + " Nothing was sent." + (keptChanges ? " Your changes are kept." : "")
	}

	/// The agent name and workspace line under a Slack message, as Slack shows it.
	public func attribution(workspaceName: String?) -> String? {
		guard kind == .slack, let agentName else { return nil }
		guard let workspace = workspaceName?.trimmed.nonEmpty else { return agentName }
		return "\(agentName) · \(workspace)"
	}

	// MARK: Frame

	/// Where it goes: the To recipients, or the Slack channel. Nil when nothing says.
	public var toText: String? {
		if kind == .slack { return detail(["channel"]) }
		let line = preview.recipients.filter { $0.role != "cc" }.map(\.displayText).filter { !$0.isEmpty }
			.joined(separator: ", ")
		return line.nonEmpty
	}

	/// A message that goes to someone, with nobody to send it to. Send stays off.
	public var hasNoRecipient: Bool {
		switch kind {
		case .email, .linkedinMessage, .slack: toText == nil
		case .linkedinPost, .other: false
		}
	}

	/// The first person it goes to, by name, or the Slack channel.
	public var recipientName: String? {
		if kind == .slack { return detail(["channel"]) }
		guard let first = preview.recipients.first(where: { $0.role != "cc" }) else { return nil }
		return (first.name?.trimmed.nonEmpty ?? first.address?.trimmed.nonEmpty)
	}

	/// The rows the channel shows above the text, in reading order. A row the draft does not carry
	/// is left out, never invented (From and Subject).
	public var rows: [Row] {
		var rows: [Row] = []
		func add(_ label: String, _ value: String?) {
			if let value = value?.trimmed.nonEmpty { rows.append(Row(label: label, value: value)) }
		}
		let to = Row(label: "To", value: toText ?? Self.noRecipientValue, isError: toText == nil)
		switch kind {
		case .email:
			rows.append(to)
			add("Cc", preview.recipients.filter { $0.role == "cc" }.map(\.displayText).filter { !$0.isEmpty }.joined(separator: ", "))
			add("From", detail(["from"]))
			add("Subject", preview.subject)
		case .linkedinMessage:
			rows.append(to)
			add("From", detail(["from", "posting as", "account"]))
		case .linkedinPost:
			add("Posting as", detail(["posting as", "as", "account", "from"]))
		case .slack:
			rows.append(to)
			add("As", detail(["as"]) ?? agentName)
		case .other:
			rows = preview.metaRows.map { Row(label: $0.label, value: $0.value) }
		}
		return rows
	}

	private func detail(_ labels: [String]) -> String? {
		for label in labels {
			if let found = preview.details.first(where: { $0.label.trimmed.lowercased() == label && !$0.value.trimmed.isEmpty }) {
				return found.value.trimmed
			}
		}
		return nil
	}
}

/// When a question posted with a draft is only the draft's own Send, Edit and Skip, the card is the
/// whole decision and the question is not drawn. A question that offers more (which of two
/// recipients, a different channel) stays, with the card under it.
public enum DraftQuestionRule {
	/// Words an option may use and still be only Send, Edit or Skip: "Send as written", "I will edit
	/// first", "Hold", "Not now". Channel nouns (email, message, reply) are left out on purpose: "Send
	/// as email" and "Send as message" choose a channel, which the card cannot answer.
	private static let approvalWords: Set<String> = [
		"send", "sending", "approve", "approved", "post", "publish", "as", "written", "is", "it", "this", "that",
		"now", "yes", "no", "ok", "okay", "go", "ahead", "looks", "good", "great", "fine", "edit", "edited",
		"first", "i", "ill", "will", "let", "me", "change", "changes", "tweak", "revise", "rewrite", "skip",
		"hold", "wait", "not", "dont", "don", "t", "do", "cancel", "discard", "later", "draft",
		"the", "and", "then", "recommended", "my", "own", "myself", "off", "back",
	]

	/// True when every option of the one question reads as Send, Edit or Skip.
	public static func isOnlyApproval(_ questions: [ChatQuestionItem]) -> Bool {
		guard questions.count == 1, let question = questions.first, !question.multiSelect, !question.options.isEmpty
		else { return false }
		return question.options.allSatisfy { option in
			let words = ChatQuestionItem.Option.strippingRecommended(option.label).lowercased()
				.split(whereSeparator: { !$0.isLetter }).map(String.init)
			return !words.isEmpty && words.allSatisfy(approvalWords.contains)
		}
	}
}
