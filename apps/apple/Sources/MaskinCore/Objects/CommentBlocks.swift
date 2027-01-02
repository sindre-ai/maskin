import Foundation

/// The decision an agent attached to a comment (`data.decision`): a question and two or three
/// options, the way the web shows it on the timeline.
public struct CommentDecision: Sendable, Equatable {
	public var title: String
	public var summary: String
	public var options: [DecisionOption]
	/// When the ask runs out. With a default on one option, what happens then.
	public var expiresAt: Date?

	/// What happens if nobody answers, when the card names a default.
	public var silenceLine: String? { SilenceDefault.line(options: options, expiresAt: expiresAt) }

	public static func parse(_ value: JSONValue?) -> CommentDecision? {
		guard case .object(let fields)? = value, case .array(let raw)? = fields["options"] else { return nil }
		let options: [DecisionOption] = raw.compactMap { entry in
			guard let label = entry["label"]?.stringValue, !label.isEmpty else { return nil }
			var consequences: [String] = []
			if case .array(let items)? = entry["consequences"] { consequences = items.compactMap(\.stringValue) }
			var recommended = false
			if case .bool(let b)? = entry["recommended"] { recommended = b }
			var destructive = false
			if case .bool(let b)? = entry["destructive"] { destructive = b }
			var defaultOnSilence = false
			if case .bool(let b)? = entry["default_on_silence"] { defaultOnSilence = b }
			return DecisionOption(
				label: label, consequences: consequences, recommended: recommended, destructive: destructive,
				defaultOnSilence: defaultOnSilence)
		}
		guard options.count >= 2 else { return nil }
		let title = fields["title"]?.stringValue ?? fields["ask"]?.stringValue ?? ""
		return CommentDecision(
			title: title, summary: fields["summary"]?.stringValue ?? "", options: options,
			expiresAt: fields["expires_at"]?.stringValue.flatMap(SilenceDefault.date))
	}

	/// The option a reply answers with: its text is one of the labels, whoever wrote it.
	public func answer(in replies: [String]) -> String? {
		let labels = Dictionary(options.map { ($0.label.lowercased(), $0.label) }, uniquingKeysWith: { a, _ in a })
		for reply in replies {
			if let label = labels[reply.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()] { return label }
		}
		return nil
	}
}

/// The server's record of how a decision card ended (`data.answer`): on the person's reply for a
/// tap or a typed answer, on the card itself for a default or a lapse. Only the server writes it.
public struct CardAnswerRecord: Sendable, Equatable {
	public enum Via: String, Sendable {
		case tap, typed, `default`, lapsed
	}

	public var via: Via
	public var optionLabel: String?
	public var answeredAt: Date?

	public static func parse(_ value: JSONValue?) -> CardAnswerRecord? {
		guard case .object(let fields)? = value, let raw = fields["via"]?.stringValue, let via = Via(rawValue: raw)
		else { return nil }
		let label = fields["option_label"]?.stringValue
		return CardAnswerRecord(
			via: via, optionLabel: (label?.isEmpty == false) ? label : nil,
			answeredAt: fields["answered_at"]?.stringValue.flatMap(SilenceDefault.date))
	}
}

/// A reply under a decision card, as far as the answered row needs it.
public struct DecisionReply: Sendable, Equatable {
	public var text: String
	public var actorId: String?
	public var date: Date?
	public var record: CardAnswerRecord?

	public init(text: String, actorId: String?, date: Date?, record: CardAnswerRecord?) {
		self.text = text
		self.actorId = actorId
		self.date = date
		self.record = record
	}
}

/// The quiet row an ended decision card settles into: the answer, who gave it and when.
public struct DecisionAnswerRow: Sendable, Equatable {
	/// The option chosen, the first line of a typed answer, or "No answer" for a lapsed card.
	public var text: String
	public var isLapsed: Bool
	/// Null when nobody answered: a lapse, or a default carried out.
	public var actorId: String?
	public var date: Date?

	/// "Answered: Hold", or "No answer" for a card that lapsed.
	public var title: String { isLapsed ? text : "Answered: \(text)" }
}

extension CommentDecision {
	/// How this card ended, or nil while it is open. The server's record on a reply wins; a reply
	/// from before the record existed is matched by its text naming an option; a lapse or a default
	/// comes from the card's own record. Same reading as the web timeline.
	public func answerRow(card: CardAnswerRecord?, replies: [DecisionReply]) -> DecisionAnswerRow? {
		if let reply = replies.first(where: { $0.record?.via == .tap || $0.record?.via == .typed }) {
			let text: String
			if reply.record?.via == .typed {
				text = reply.text.split(whereSeparator: \.isNewline).first.map { String($0).trimmingCharacters(in: .whitespaces) } ?? ""
			} else {
				text = reply.record?.optionLabel ?? reply.text.trimmingCharacters(in: .whitespacesAndNewlines)
			}
			return DecisionAnswerRow(
				text: text, isLapsed: false, actorId: reply.actorId, date: reply.record?.answeredAt ?? reply.date)
		}
		for reply in replies {
			if let label = answer(in: [reply.text]) {
				return DecisionAnswerRow(text: label, isLapsed: false, actorId: reply.actorId, date: reply.date)
			}
		}
		switch card?.via {
		case .lapsed?:
			return DecisionAnswerRow(text: "No answer", isLapsed: true, actorId: nil, date: card?.answeredAt)
		case .default?:
			guard let label = card?.optionLabel else { return nil }
			return DecisionAnswerRow(text: "\(label) (default)", isLapsed: false, actorId: nil, date: card?.answeredAt)
		default:
			return nil
		}
	}
}

public enum CommentTasks {
	/// Task object ids in `data.metadata.tasks`, unique, at most 25.
	public static func ids(in data: JSONValue?) -> [String] {
		guard case .array(let raw)? = data?["metadata"]?["tasks"] else { return [] }
		var seen = Set<String>()
		var ids: [String] = []
		for value in raw {
			guard let id = value.stringValue, UUID(uuidString: id) != nil, seen.insert(id).inserted else { continue }
			ids.append(id)
			if ids.count == 25 { break }
		}
		return ids
	}

	public static let doneStatuses: Set<String> = ["done", "completed", "succeeded"]
}
