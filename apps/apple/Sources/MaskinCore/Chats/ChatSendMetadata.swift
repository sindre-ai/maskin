import Foundation

/// A file already uploaded to the workspace, referenced from a message
/// (`metadata.attachments[]` in the API).
public struct ChatAttachmentRef: Codable, Sendable, Equatable, Hashable, Identifiable {
	public var fileID: String
	public var name: String?
	public var mimeType: String?
	public var sizeBytes: Int?

	public var id: String { fileID }

	public init(fileID: String, name: String? = nil, mimeType: String? = nil, sizeBytes: Int? = nil) {
		self.fileID = fileID
		self.name = name
		self.mimeType = mimeType
		self.sizeBytes = sizeBytes
	}

	enum CodingKeys: String, CodingKey {
		case fileID = "file_id", name, mimeType = "mime_type", sizeBytes = "size_bytes"
	}
}

/// The human's reply to an agent's question (`metadata.question_answer`).
public struct ChatQuestionAnswer: Codable, Sendable, Equatable {
	public struct Answer: Codable, Sendable, Equatable {
		public var header: String
		public var selected: [String]
		public init(header: String, selected: [String]) {
			self.header = header
			self.selected = selected
		}
	}

	/// The pick a dismissed question carries (the X on the card), so every device closes it.
	public static let dismissedPick = "Dismissed"

	public var questionMessageID: Int
	public var answers: [Answer]

	public init(questionMessageID: Int, answers: [Answer]) {
		self.questionMessageID = questionMessageID
		self.answers = answers
	}

	enum CodingKeys: String, CodingKey {
		case questionMessageID = "question_message_id", answers
	}
}

/// How a card was answered (`metadata.card_answer`): a person's decline of an agent's request,
/// which the card reads back so it still says "Declined" after a reload.
public struct ChatCardAnswer: Codable, Sendable, Equatable {
	public enum Outcome: String, Codable, Sendable { case declined, done }

	public var messageID: Int
	public var outcome: Outcome

	public init(messageID: Int, outcome: Outcome) {
		self.messageID = messageID
		self.outcome = outcome
	}

	enum CodingKeys: String, CodingKey { case messageID = "message_id", outcome }
}

/// The intro step a message was sent from (`metadata.from_suggested_step`). Client-supplied and
/// carrying no authority; it only lets tap-to-start be counted from saved messages.
public struct ChatSuggestedStepRef: Codable, Sendable, Equatable {
	public var introMessageID: Int
	public var index: Int

	public init(introMessageID: Int, index: Int) {
		self.introMessageID = introMessageID
		self.index = index
	}

	enum CodingKeys: String, CodingKey { case introMessageID = "intro_message_id", index }
}

/// Where a chat was started from (`metadata.started_from`), a category only. Client-supplied and
/// carrying no authority; it only lets chats started from the share sheet be counted from saved
/// messages.
public enum ChatStartedFrom: String, Codable, Sendable, Equatable {
	case share
}

/// The client-supplied part of a message's `metadata`. Exactly the keys the API accepts, so the
/// encoded form can go straight on the wire (and be stored in the outbox).
public struct ChatSendMetadata: Codable, Sendable, Equatable {
	public static let maxAttachments = 30
	public static let maxMentions = 50

	public var attachments: [ChatAttachmentRef]?
	/// Actor ids. The backend auto-joins a mentioned agent that is not yet a participant.
	public var mentions: [String]?
	public var questionAnswer: ChatQuestionAnswer?
	/// A card button's nudge to the agent: delivered, but not something to read in the chat.
	public var hiddenFromChat: Bool?
	public var cardAnswer: ChatCardAnswer?
	public var fromSuggestedStep: ChatSuggestedStepRef?
	/// Set on the first message of a chat started from the share sheet.
	public var startedFrom: ChatStartedFrom?
	/// Server id of the message a reply quotes. Free-form message metadata, so no API change; it
	/// lets the quote find its original exactly instead of matching text.
	public var quotedMessageId: Int?

	public init(
		attachments: [ChatAttachmentRef]? = nil, mentions: [String]? = nil,
		questionAnswer: ChatQuestionAnswer? = nil, hiddenFromChat: Bool? = nil,
		cardAnswer: ChatCardAnswer? = nil, fromSuggestedStep: ChatSuggestedStepRef? = nil,
		quotedMessageId: Int? = nil, startedFrom: ChatStartedFrom? = nil
	) {
		self.attachments = attachments?.isEmpty == true ? nil : attachments
		self.mentions = mentions?.isEmpty == true ? nil : mentions
		self.questionAnswer = questionAnswer
		self.hiddenFromChat = hiddenFromChat == true ? true : nil
		self.cardAnswer = cardAnswer
		self.fromSuggestedStep = fromSuggestedStep
		self.quotedMessageId = quotedMessageId
		self.startedFrom = startedFrom
	}

	enum CodingKeys: String, CodingKey {
		case attachments, mentions, questionAnswer = "question_answer"
		case hiddenFromChat = "hidden_from_chat", cardAnswer = "card_answer"
		case fromSuggestedStep = "from_suggested_step", quotedMessageId = "quoted_message_id"
		case startedFrom = "started_from"
	}

	public var isEmpty: Bool {
		attachments == nil && mentions == nil && questionAnswer == nil && hiddenFromChat == nil
			&& cardAnswer == nil
			&& fromSuggestedStep == nil && quotedMessageId == nil && startedFrom == nil
	}

	/// The same data as a `JSONValue`, so an optimistic bubble reads it exactly like a server row.
	public var jsonValue: JSONValue? {
		guard !isEmpty, let data = try? JSONEncoder().encode(self) else { return nil }
		return try? JSONDecoder().decode(JSONValue.self, from: data)
	}
}

// MARK: - Reading a message's metadata

/// A question card answered from the card itself (`metadata.question_answered`, written by the
/// server when a person answers with `POST .../answer`): when, who and what they picked. No message
/// is posted for it, so this stamp is the only record on the chat.
public struct ChatQuestionStamp: Sendable, Equatable {
	public var at: Date?
	public var actorID: String
	public var answers: [ChatQuestionAnswer.Answer]

	public init(at: Date?, actorID: String, answers: [ChatQuestionAnswer.Answer]) {
		self.at = at
		self.actorID = actorID
		self.answers = answers
	}
}

/// One question an agent asked (`metadata.question.questions[]`).
public struct ChatQuestionItem: Sendable, Equatable, Identifiable {
	public struct Option: Sendable, Equatable, Hashable {
		public var label: String
		public var detail: String?
		/// The agent's suggested choice: `recommended: true` on the option, or the
		/// "(Recommended)" suffix Claude's question tool conventionally appends to a label.
		public var recommended = false
		/// The label exactly as the agent wrote it, when `label` had a "(Recommended)" decoration
		/// taken off. The server checks an answer against the card's own labels, so this is what
		/// goes back on a tap on the card. Nil when the two are the same.
		public var rawLabel: String?

		public init(label: String, detail: String? = nil, recommended: Bool = false, rawLabel: String? = nil) {
			self.label = label
			self.detail = detail
			self.recommended = recommended
			self.rawLabel = rawLabel
		}

		/// What the server knows this option as.
		public var serverLabel: String { rawLabel ?? label }

		/// `label` without a trailing "(Recommended)" / "[recommended]" decoration.
		public static func strippingRecommended(_ label: String) -> String {
			let pattern = #"\s*[\(\[]\s*recommended\s*[\)\]]\s*$"#
			let stripped = label.replacingOccurrences(
				of: pattern, with: "", options: [.regularExpression, .caseInsensitive])
			return stripped.isEmpty ? label : stripped
		}
	}

	public var index: Int
	public var header: String
	public var question: String
	public var multiSelect: Bool
	public var options: [Option]

	public var id: Int { index }

	public init(index: Int, header: String, question: String, multiSelect: Bool, options: [Option]) {
		self.index = index
		self.header = header
		self.question = question
		self.multiSelect = multiSelect
		self.options = options
	}
}

extension ChatMessage {
	/// A card button's nudge to the agent, or a helper's result handed back to the agent that
	/// started it: delivered, but not something to read in the chat (the web hides them too).
	public var isHiddenFromChat: Bool {
		metadata?["hidden_from_chat"]?.boolValue == true || metadata?["helper_return"] != nil
	}

	/// How a person answered an agent's card, when this message is that answer.
	public var cardAnswer: ChatCardAnswer? {
		guard let raw = metadata?["card_answer"], let id = raw["message_id"]?.intValue,
			let outcome = raw["outcome"]?.stringValue.flatMap(ChatCardAnswer.Outcome.init(rawValue:))
		else { return nil }
		return ChatCardAnswer(messageID: id, outcome: outcome)
	}

	public var attachments: [ChatAttachmentRef] {
		guard case .array(let items)? = metadata?["attachments"] else { return [] }
		return items.compactMap { item in
			guard let id = item["file_id"]?.stringValue else { return nil }
			return ChatAttachmentRef(
				fileID: id, name: item["name"]?.stringValue, mimeType: item["mime_type"]?.stringValue,
				sizeBytes: item["size_bytes"]?.intValue)
		}
	}

	public var mentionIDs: [String] {
		guard case .array(let ids)? = metadata?["mentions"] else { return [] }
		return ids.compactMap(\.stringValue)
	}

	/// True when the message text is only the markdown copy of its question card, which the backend
	/// writes as `content` for readers without a card (`formatQuestionsAsMarkdown`). The card shows
	/// every question and option description itself, so the copy is not drawn above it. Words the
	/// agent wrote of its own never match, and stay.
	public var isQuestionTwin: Bool {
		guard case .array(let items)? = metadata?["question"]?["questions"] else { return false }
		let twin = items.compactMap { item -> String? in
			guard let question = item["question"]?.stringValue, case .array(let options)? = item["options"]
			else { return nil }
			let lines = options.compactMap { option -> String? in
				guard let label = option["label"]?.stringValue else { return nil }
				guard let detail = option["description"]?.stringValue, !detail.isEmpty else {
					return "- **\(label)**"
				}
				return "- **\(label)** — \(detail)"
			}
			return ([question] + lines).joined(separator: "\n")
		}.joined(separator: "\n\n")
		return !twin.isEmpty && twin == content
	}

	/// The agent's questions, when this message carries any (backend-owned `metadata.question`).
	public var questions: [ChatQuestionItem] {
		guard case .array(let items)? = metadata?["question"]?["questions"] else { return [] }
		return items.enumerated().compactMap { index, item in
			guard let header = item["header"]?.stringValue, let question = item["question"]?.stringValue,
				case .array(let rawOptions)? = item["options"]
			else { return nil }
			let options = rawOptions.compactMap { option -> ChatQuestionItem.Option? in
				guard let raw = option["label"]?.stringValue else { return nil }
				// The answer sent back is the plain label, never the "(Recommended)" decoration.
				let label = ChatQuestionItem.Option.strippingRecommended(raw)
				return .init(
					label: label, detail: option["description"]?.stringValue,
					recommended: option["recommended"]?.boolValue == true || label != raw,
					rawLabel: label == raw ? nil : raw)
			}
			guard !options.isEmpty else { return nil }
			return ChatQuestionItem(
				index: index, header: header, question: question,
				multiSelect: item["multi_select"]?.boolValue == true, options: options)
		}
	}

	/// The answer the server stamped on this question card, when a person answered from the card.
	public var questionStamp: ChatQuestionStamp? {
		guard let raw = metadata?["question_answered"], let actor = raw["by_actor_id"]?.stringValue,
			case .array(let items)? = raw["answers"]
		else { return nil }
		let answers = items.compactMap { item -> ChatQuestionAnswer.Answer? in
			guard let header = item["header"]?.stringValue, case .array(let picked)? = item["selected"] else { return nil }
			return .init(header: header, selected: picked.compactMap(\.stringValue))
		}
		return ChatQuestionStamp(at: ChatDates.parse(raw["at"]?.stringValue), actorID: actor, answers: answers)
	}

	/// True for a question a helper agent asked: its answer lives in the helper's own thread.
	public var isHelperQuestion: Bool { metadata?["question"]?["reply_to_session"]?.boolValue == true }

	/// True when the person closed the card with its X rather than answering.
	public var dismissedQuestion: Bool {
		questionAnswers.contains { $0.selected == [ChatQuestionAnswer.dismissedPick] }
	}

	/// The session whose turn asked the question.
	public var questionSessionID: String? { metadata?["question"]?["session_id"]?.stringValue }

	/// For a human reply to a question: the message it answers.
	public var answeredQuestionID: Int? { metadata?["question_answer"]?["question_message_id"]?.intValue }

	/// The question this message answers, only when its answers hold at least one chosen option.
	/// An empty or malformed pick answers nothing, so its card is not hidden with no summary.
	public var usableAnsweredQuestionID: Int? {
		questionAnswers.contains { $0.selected.contains { !$0.isEmpty } } ? answeredQuestionID : nil
	}

	/// What the human picked, when this message answers a question.
	public var questionAnswers: [ChatQuestionAnswer.Answer] {
		guard case .array(let items)? = metadata?["question_answer"]?["answers"] else { return [] }
		return items.compactMap { item in
			guard let header = item["header"]?.stringValue, case .array(let picked)? = item["selected"]
			else { return nil }
			return .init(header: header, selected: picked.compactMap(\.stringValue))
		}
	}
}

extension JSONValue {
	var intValue: Int? {
		if case .number(let n) = self, n.rounded() == n { return Int(n) }
		return nil
	}

}
