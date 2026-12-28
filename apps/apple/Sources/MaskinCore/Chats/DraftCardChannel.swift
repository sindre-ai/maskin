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
	/// The network when the draft is a social post. A post is approved, not sent: Instagram and
	/// Facebook are published by the person by hand.
	private let network: ObjectPreview.PostNetwork?

	public init(preview: ObjectPreview, agentName: String? = nil) {
		self.preview = preview
		self.network = ObjectPreview.PostNetwork(kind: preview.kind)
		self.agentName = agentName?.trimmed.nonEmpty
		switch preview.kind {
		case "email": kind = .email
		case "linkedin_message", "linkedin_connection_request": kind = .linkedinMessage
		case "linkedin_post": kind = .linkedinPost
		case "slack_message": kind = .slack
		default: kind = .other
		}
	}

	/// The draft shows this many lines until the reader opens it with Show full draft.
	public static let previewLineLimit = 2

	// MARK: Words

	/// The primary button: it names the action.
	public var sendLabel: String {
		if network != nil { return "Approve post" }
		return switch kind {
		case .email: "Send email"
		case .linkedinPost: "Post to LinkedIn"
		case .linkedinMessage, .slack: "Send message"
		case .other: "Send"
		}
	}

	public static let sendingLabel = "Sending\u{2026}"
	public static let approvingLabel = "Approving\u{2026}"
	public static let tryAgainLabel = "Try again"
	/// The quiet button: the same action as Skip, in the words of the approval card.
	public static let dontSendLabel = "Don't send"
	public static let showFullDraftLabel = "Show full draft"
	public static let hideDraftLabel = "Hide draft"
	/// The primary button while the draft is cut: its first tap opens the full text and sends nothing.
	public static let readFullDraftLabel = "Read full draft to send"
	public static let dontPostLabel = "Don't post"
	public static let readFullPostLabel = "Read full post to approve"

	/// The quiet button: a post is not posted, anything else is not sent.
	public var declineLabel: String { network == nil ? Self.dontSendLabel : Self.dontPostLabel }
	/// The primary button while the draft is cut.
	public var readFullLabel: String { network == nil ? Self.readFullDraftLabel : Self.readFullPostLabel }
	/// The primary button while the action is in flight.
	public var progressLabel: String { network == nil ? Self.sendingLabel : Self.approvingLabel }

	/// The one over-limit line for a post, on every card: "This is 63 characters over the limit. Shorten it to approve."
	public static func overLimitLine(_ over: Int) -> String {
		"This is \(over) \(over == 1 ? "character" : "characters") over the limit. Shorten it to approve."
	}
	public static let noRecipientValue = "No recipient"

	/// What the card asks, naming the action and who it goes to: "Send this email to Dana?". A kind
	/// with no wording of its own gets nil, and the card keeps the draft's own title.
	public var question: String? {
		if let network { return "Approve this \(network.displayName) post?" }
		return switch kind {
		case .email: recipientName.map { "Send this email to \($0)?" } ?? "Send this email?"
		case .linkedinMessage, .slack: recipientName.map { "Send this message to \($0)?" } ?? "Send this message?"
		case .linkedinPost: "Post this to LinkedIn?"
		case .other: nil
		}
	}

	/// The one sentence under the question. Written by the product, never by the agent: one per
	/// kind of send, all the same for now, so a kind that needs its own wording is one more line here.
	public var ruleSentence: String {
		switch network {
		case .linkedin: return "Approving posts it to your LinkedIn profile as shown."
		case .instagram, .facebook: return "Approving says this is final. You publish it yourself."
		case nil: return "Sending something to other people always asks you first."
		}
	}

	/// The link that opens what was sent, next to the folded line.
	public var viewLabel: String {
		if network != nil { return "View post" }
		return switch kind {
		case .email: "View email"
		case .linkedinMessage, .slack: "View message"
		case .linkedinPost: "View post"
		case .other: "View"
		}
	}

	/// The line once it has gone: "Sent to Mette Holm at 20:31". `time` is the clock time this phone
	/// saw the send finish; the server keeps none the app reads, so after a reload there is no time
	/// and none is shown.
	public func sentLine(at time: String? = nil) -> String {
		// Instagram and Facebook are published by the person: the line says it is approved, not posted.
		if let network, network != .linkedin {
			return (time.map { "Approved at \($0)" } ?? "Approved") + ". You publish it yourself."
		}
		let line: String =
			switch kind {
			case .linkedinPost: "Posted to LinkedIn"
			case .linkedinMessage: recipientName.map { "Sent to \($0) on LinkedIn" } ?? "Sent on LinkedIn"
			case .email, .slack, .other: recipientName.map { "Sent to \($0)" } ?? "Sent"
			}
		return time.map { "\(line) at \($0)" } ?? line
	}

	/// The line after Don't send: "Not sent. You declined at 20:31." (a post: "Not posted."). Without a
	/// time (a reload) it reads "Not sent. You declined."
	public func declinedLine(at time: String? = nil) -> String {
		let head = network != nil ? "Not approved." : "Not sent."
		return time.map { "\(head) You declined at \($0)." } ?? "\(head) You declined."
	}

	/// The title of the error card: "Couldn't send the email".
	public var failureTitle: String {
		if let network, network != .linkedin { return "Couldn't approve the post" }
		return switch kind {
		case .email: "Couldn't send the email"
		case .linkedinMessage, .slack: "Couldn't send the message"
		case .linkedinPost: "Couldn't post to LinkedIn"
		case .other: "Couldn't send"
		}
	}

	/// A clock time as the card writes it, "20:31".
	public static func clock(_ date: Date, calendar: Calendar = .current, locale: Locale = .current) -> String {
		date.formatted(
			Date.FormatStyle(
				date: .omitted, time: .shortened, locale: locale, calendar: calendar, timeZone: calendar.timeZone))
	}

	/// Under the frame while Send is off for want of a recipient.
	public var noRecipientLine: String {
		"Add a recipient to send. Ask \(agentName ?? "the agent") in the chat."
	}

	/// Why Send is off for want of something in the draft itself; nil when nothing is missing. The
	/// card does not edit the subject, so a missing one is for the agent to add.
	public func blockedLine(body: String, subject: String?, limit: Int? = nil) -> String? {
		if body.trimmed.isEmpty { return "Add some text to send." }
		if let limit, body.utf16.count > limit {
			if network != nil { return Self.overLimitLine(body.utf16.count - limit) }
			return "\(body.utf16.count - limit) characters over the limit. Shorten it to send."
		}
		if kind == .email, (subject ?? "").trimmed.isEmpty {
			return "Add a subject to send. Ask \(agentName ?? "the agent") in the chat."
		}
		return nil
	}

	/// The cause under the error title, then that nothing was sent. The text the reader typed stays
	/// in the card.
	public func failureLine(_ reason: String, keptChanges: Bool) -> String {
		let cleaned = reason.trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "."))
		let head = cleaned.isEmpty ? "" : "\(cleaned). "
		return head + (kind == .linkedinPost ? "Nothing was posted." : (network != nil ? "Nothing was approved." : "Nothing was sent.")) + (keptChanges ? " Your changes are kept." : "")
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
			rows = preview.visibleMetaRows.map { Row(label: $0.label, value: $0.value) }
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
