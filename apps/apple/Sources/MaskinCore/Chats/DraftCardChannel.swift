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
		if network != nil { return L10n.tr("Approve post") }
		return switch kind {
		case .email: L10n.tr("Send email")
		case .linkedinPost: L10n.tr("Post to LinkedIn")
		case .linkedinMessage, .slack: L10n.tr("Send message")
		case .other: L10n.tr("Send")
		}
	}

	public static var sendingLabel: String { L10n.tr("Sending\u{2026}") }
	public static var approvingLabel: String { L10n.tr("Approving\u{2026}") }
	public static var tryAgainLabel: String { L10n.tr("Try again") }
	/// The quiet button: the same action as Skip, in the words of the approval card.
	public static var dontSendLabel: String { L10n.tr("Don't send") }
	public static var showFullDraftLabel: String { L10n.tr("Show full draft") }
	public static var hideDraftLabel: String { L10n.tr("Hide draft") }
	/// The primary button while the draft is cut: its first tap opens the full text and sends nothing.
	public static var readFullDraftLabel: String { L10n.tr("Read full draft to send") }
	public static var dontPostLabel: String { L10n.tr("Don't post") }
	public static var readFullPostLabel: String { L10n.tr("Read full post to approve") }

	/// The quiet button: a post is not posted, anything else is not sent.
	public var declineLabel: String { network == nil ? Self.dontSendLabel : Self.dontPostLabel }
	/// The primary button while the draft is cut.
	public var readFullLabel: String { network == nil ? Self.readFullDraftLabel : Self.readFullPostLabel }
	/// The primary button while the action is in flight.
	public var progressLabel: String { network == nil ? Self.sendingLabel : Self.approvingLabel }

	/// The one over-limit line for a post, on every card: "This is 63 characters over the limit. Shorten it to approve."
	public static func overLimitLine(_ over: Int) -> String {
		over == 1
			? L10n.tr("This is 1 character over the limit. Shorten it to approve.")
			: L10n.tr("This is {{count}} characters over the limit. Shorten it to approve.", ["count": String(over)])
	}
	public static var noRecipientValue: String { L10n.tr("No recipient") }

	/// What the card asks, naming the action and who it goes to: "Send this email to Dana?". A kind
	/// with no wording of its own gets nil, and the card keeps the draft's own title.
	public var question: String? {
		if let network { return L10n.tr("Approve this {{network}} post?", ["network": network.displayName]) }
		return switch kind {
		case .email:
			recipientName.map { L10n.tr("Send this email to {{name}}?", ["name": $0]) } ?? L10n.tr("Send this email?")
		case .linkedinMessage, .slack:
			recipientName.map { L10n.tr("Send this message to {{name}}?", ["name": $0]) }
				?? L10n.tr("Send this message?")
		case .linkedinPost: L10n.tr("Post this to LinkedIn?")
		case .other: nil
		}
	}

	/// The one sentence under the question. Written by the product, never by the agent: one per
	/// kind of send, all the same for now, so a kind that needs its own wording is one more line here.
	public var ruleSentence: String {
		switch network {
		case .linkedin: return L10n.tr("Approving posts it to your LinkedIn profile as shown.")
		case .instagram, .facebook: return L10n.tr("Approving says this is final. You publish it yourself.")
		case nil: return L10n.tr("Sending something to other people always asks you first.")
		}
	}

	/// The link that opens what was sent, next to the folded line.
	public var viewLabel: String {
		if network != nil { return L10n.tr("View post") }
		return switch kind {
		case .email: L10n.tr("View email")
		case .linkedinMessage, .slack: L10n.tr("View message")
		case .linkedinPost: L10n.tr("View post")
		case .other: L10n.tr("View")
		}
	}

	/// The line once it has gone: "Sent to Mette Holm at 20:31". `time` is the clock time this phone
	/// saw the send finish; the server keeps none the app reads, so after a reload there is no time
	/// and none is shown.
	public func sentLine(at time: String? = nil) -> String {
		// Instagram and Facebook are published by the person: the line says it is approved, not posted.
		if let network, network != .linkedin {
			if let time { return L10n.tr("Approved at {{time}}. You publish it yourself.", ["time": time]) }
			return L10n.tr("Approved. You publish it yourself.")
		}
		let line: String =
			switch kind {
			case .linkedinPost: L10n.tr("Posted to LinkedIn")
			case .linkedinMessage:
				recipientName.map { L10n.tr("Sent to {{name}} on LinkedIn", ["name": $0]) } ?? L10n.tr("Sent on LinkedIn")
			case .email, .slack, .other:
				recipientName.map { L10n.tr("Sent to {{name}}", ["name": $0]) } ?? L10n.tr("Sent")
			}
		return time.map { L10n.tr("{{line}} at {{time}}", ["line": line, "time": $0]) } ?? line
	}

	/// The line after Don't send: "Not sent. You declined at 20:31." (a post: "Not posted."). Without a
	/// time (a reload) it reads "Not sent. You declined."
	public func declinedLine(at time: String? = nil) -> String {
		if network != nil {
			return time.map { L10n.tr("Not approved. You declined at {{time}}.", ["time": $0]) }
				?? L10n.tr("Not approved. You declined.")
		}
		return time.map { L10n.tr("Not sent. You declined at {{time}}.", ["time": $0]) } ?? L10n.tr("Not sent. You declined.")
	}

	/// The title of the error card: "Couldn't send the email".
	public var failureTitle: String {
		if let network, network != .linkedin { return L10n.tr("Couldn't approve the post") }
		return switch kind {
		case .email: L10n.tr("Couldn't send the email")
		case .linkedinMessage, .slack: L10n.tr("Couldn't send the message")
		case .linkedinPost: L10n.tr("Couldn't post to LinkedIn")
		case .other: L10n.tr("Couldn't send")
		}
	}

	/// A clock time as the card writes it, "20:31".
	public static func clock(_ date: Date, calendar: Calendar = .current, locale: Locale = UIFormat.locale) -> String {
		date.formatted(
			Date.FormatStyle(
				date: .omitted, time: .shortened, locale: locale, calendar: calendar, timeZone: calendar.timeZone))
	}

	/// Under the frame while Send is off for want of a recipient.
	public var noRecipientLine: String {
		L10n.tr("Add a recipient to send. Ask {{agent}} in the chat.", ["agent": agentName ?? L10n.tr("the agent")])
	}

	/// Why Send is off for want of something in the draft itself; nil when nothing is missing. The
	/// card does not edit the subject, so a missing one is for the agent to add.
	public func blockedLine(body: String, subject: String?, limit: Int? = nil) -> String? {
		if body.trimmed.isEmpty { return L10n.tr("Add some text to send.") }
		if let limit, body.utf16.count > limit {
			if network != nil { return Self.overLimitLine(body.utf16.count - limit) }
			return L10n.tr(
				"{{count}} characters over the limit. Shorten it to send.", ["count": String(body.utf16.count - limit)])
		}
		if kind == .email, (subject ?? "").trimmed.isEmpty {
			return L10n.tr("Add a subject to send. Ask {{agent}} in the chat.", ["agent": agentName ?? L10n.tr("the agent")])
		}
		return nil
	}

	/// The cause under the error title, then that nothing was sent. The text the reader typed stays
	/// in the card.
	public func failureLine(_ reason: String, keptChanges: Bool) -> String {
		let cleaned = reason.trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "."))
		let head = cleaned.isEmpty ? "" : "\(cleaned). "
		let nothing =
			kind == .linkedinPost
			? L10n.tr("Nothing was posted.")
			: (network != nil ? L10n.tr("Nothing was approved.") : L10n.tr("Nothing was sent."))
		return head + nothing + (keptChanges ? " " + L10n.tr("Your changes are kept.") : "")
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
		let to = Row(label: L10n.tr("To"), value: toText ?? Self.noRecipientValue, isError: toText == nil)
		switch kind {
		case .email:
			rows.append(to)
			add(L10n.tr("Cc"), preview.recipients.filter { $0.role == "cc" }.map(\.displayText).filter { !$0.isEmpty }.joined(separator: ", "))
			add(L10n.tr("From"), detail(["from"]))
			add(L10n.tr("Subject"), preview.subject)
		case .linkedinMessage:
			rows.append(to)
			add(L10n.tr("From"), detail(["from", "posting as", "account"]))
		case .linkedinPost:
			add(L10n.tr("Posting as"), detail(["posting as", "as", "account", "from"]))
		case .slack:
			rows.append(to)
			add(L10n.tr("As"), detail(["as"]) ?? agentName)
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
