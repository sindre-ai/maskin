import Foundation

/// An option an agent attached to its ask. Rendered as a tappable row; `consequences` are the
/// agent's own lines, one clause each, including the downside.
public struct DecisionOption: Sendable, Equatable, Identifiable, Codable {
	public var label: String
	public var consequences: [String]
	public var recommended: Bool
	/// Cannot be undone or reaches real people: the UI asks for a confirmation before sending it.
	public var destructive: Bool
	/// The agent carries this option out if nobody answers by the card's deadline.
	public var defaultOnSilence: Bool
	public var id: String { label }

	public init(
		label: String, consequences: [String] = [], recommended: Bool = false,
		destructive: Bool = false, defaultOnSilence: Bool = false
	) {
		self.label = label
		self.consequences = consequences
		self.recommended = recommended
		self.destructive = destructive
		self.defaultOnSilence = defaultOnSilence
	}

	// Hand-written so caches written before `destructive` existed still decode.
	public init(from decoder: any Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		label = try c.decode(String.self, forKey: .label)
		consequences = try c.decode([String].self, forKey: .consequences)
		recommended = try c.decode(Bool.self, forKey: .recommended)
		destructive = try c.decodeIfPresent(Bool.self, forKey: .destructive) ?? false
		defaultOnSilence = try c.decodeIfPresent(Bool.self, forKey: .defaultOnSilence) ?? false
	}
}

/// What happens if nobody answers a card: "If nobody answers by Fri 14 Nov, 14:00, the default is
/// "Hold"." The same line the web card shows. Nil when the card names no default or has no deadline.
public enum SilenceDefault {
	public static func line(options: [DecisionOption], expiresAt: Date?) -> String? {
		guard let expiresAt, let option = options.first(where: \.defaultOnSilence) else { return nil }
		let when = expiresAt.formatted(
			.dateTime.weekday(.abbreviated).day().month(.abbreviated).hour().minute().locale(UIFormat.locale))
		return L10n.tr(
			"If nobody answers by {{when}}, the default is \"{{option}}\".",
			["when": when, "option": option.label])
	}

	/// An ISO 8601 date-time as the server writes it, with or without fractional seconds.
	public static func date(_ s: String) -> Date? {
		let f = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
		return (try? f.parse(s)) ?? (try? Date.ISO8601FormatStyle().parse(s))
	}
}

/// The call an agent cannot make alone (`decision` on the comment that put a card in the feed).
/// An outbound message the agent drafted and wants approved (an email, a post). Shown as a bordered
/// preview inside the decision card. It carries the server's `preview` (recipients, subject, details,
/// approval state) when the draft is an object, or a `file` when the card is about a file.
public struct DecisionDraft: Sendable, Equatable, Codable {
	/// The agent's key for this message when one card carries several (`drafts`). Echoed back in
	/// the reply so the agent can tell which message was sent or skipped.
	public var id: String?
	/// What kind of draft it is ("Draft email").
	public var label: String
	public var to: String?
	public var body: String
	/// The object that holds the draft text.
	public var objectId: String?
	public var preview: ObjectPreview?
	/// Set when the card is about a file; such a draft has no body.
	public var file: FileReference?

	public init(
		id: String? = nil, label: String, to: String? = nil, body: String,
		objectId: String? = nil, preview: ObjectPreview? = nil, file: FileReference? = nil
	) {
		self.id = id
		self.label = label
		self.to = to
		self.body = body
		self.objectId = objectId
		self.preview = preview
		self.file = file
	}
}

public struct DecisionPrompt: Sendable, Equatable, Codable {
	public var title: String
	/// State of the world and what is already done.
	public var summary: String
	/// The single call that belongs to the human, first person. Empty when the title is the question.
	public var ask: String
	public var options: [DecisionOption]
	public var draft: DecisionDraft?
	/// One card, several messages: each is shown as its own preview with its own Send and Skip.
	public var drafts: [DecisionDraft]
	/// When the ask runs out. With a default on one option, what happens then.
	public var expiresAt: Date?

	public init(
		title: String, summary: String, ask: String, options: [DecisionOption],
		draft: DecisionDraft? = nil, drafts: [DecisionDraft] = [], expiresAt: Date? = nil
	) {
		self.title = title
		self.summary = summary
		self.ask = ask
		self.options = options
		self.draft = draft
		self.drafts = drafts
		self.expiresAt = expiresAt
	}

	// Hand-written so caches written before `drafts` existed still decode.
	public init(from decoder: any Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		title = try c.decode(String.self, forKey: .title)
		summary = try c.decode(String.self, forKey: .summary)
		ask = try c.decodeIfPresent(String.self, forKey: .ask) ?? ""
		options = try c.decode([DecisionOption].self, forKey: .options)
		draft = try c.decodeIfPresent(DecisionDraft.self, forKey: .draft)
		drafts = try c.decodeIfPresent([DecisionDraft].self, forKey: .drafts) ?? []
		expiresAt = try c.decodeIfPresent(Date.self, forKey: .expiresAt)
	}

	public var recommended: DecisionOption? { options.first(where: \.recommended) }

	/// The question the card puts to the person: the ask, else the title, when it reads as a
	/// question. An ask that says why the card came to them ("I will not send this alone.") is not one.
	public var question: String? {
		[ask, title].map(\.trimmed).first { $0.hasSuffix("?") }
	}

	/// What happens if nobody answers, when the card names a default.
	public var silenceLine: String? { SilenceDefault.line(options: options, expiresAt: expiresAt) }

	/// The agent's own words, trimmed; nil when it wrote none. A folded row shows its first two lines.
	public var summaryText: String? {
		let text = summary.trimmed
		return text.isEmpty ? nil : text
	}

	/// "Suggested: Send all": what the card asks, readable without opening it. Nil with no suggestion.
	public var suggestedLine: String? {
		recommended.map { L10n.tr("Suggested: {{label}}", ["label": $0.label.trimmed]) }
	}

	/// The first consequence of the suggested option, shown under its button.
	public var suggestedConsequence: String? {
		recommended?.consequences.map(\.trimmed).first { !$0.isEmpty }
	}
}

/// The latest comment that @-mentioned the reader: why the card exists.
public struct ForYouMention: Sendable, Equatable, Codable {
	public var eventId: Int
	public var actorId: String?
	public var createdAt: Date?
	public var content: String
	public var attention: Int?
	public var decision: DecisionPrompt?

	public init(
		eventId: Int, actorId: String? = nil, createdAt: Date? = nil, content: String,
		attention: Int? = nil, decision: DecisionPrompt? = nil
	) {
		self.eventId = eventId
		self.actorId = actorId
		self.createdAt = createdAt
		self.content = content
		self.attention = attention
		self.decision = decision
	}
}

/// One entry of the For You feed: an object with unread activity that mentions the reader.
/// Mirrors the web's `UnreadItem` without any generated-client types.
public struct ForYouCard: Sendable, Equatable, Identifiable, Codable {
	/// The object id (what the feed, comments and read marks all key on).
	public var id: String
	public var entityType: String
	public var objectTitle: String?
	/// `insight`, `bet`, `task`, `onboarding_session`… (open set)
	public var objectType: String?
	public var status: String?
	public var unreadCount: Int
	public var maxAttention: Int?
	/// High-water mark for mark-read. `nil` when the thread has none, in which case answering it
	/// cannot move it out of the feed.
	public var latestEventId: Int?
	public var latestActivityAt: Date?
	public var mention: ForYouMention?
	/// Position in the Chief of Staff's ranked list (0 is first). `nil` for a card that did not come
	/// from that list, which is then ordered by the reader's sort setting instead.
	public var rank: Int?

	public init(
		id: String, entityType: String = "object", objectTitle: String? = nil,
		objectType: String? = nil, status: String? = nil, unreadCount: Int = 1,
		maxAttention: Int? = nil, latestEventId: Int? = nil, latestActivityAt: Date? = nil,
		mention: ForYouMention? = nil, rank: Int? = nil
	) {
		self.id = id
		self.entityType = entityType
		self.objectTitle = objectTitle
		self.objectType = objectType
		self.status = status
		self.unreadCount = unreadCount
		self.maxAttention = maxAttention
		self.latestEventId = latestEventId
		self.latestActivityAt = latestActivityAt
		self.mention = mention
		self.rank = rank
	}

	public enum Kind: Sendable, Equatable {
		/// The agent asked for a call and authored the options.
		case decision
		/// A plain mention: read it, optionally answer.
		case thread
	}

	public var decision: DecisionPrompt? { mention?.decision }
	public var kind: Kind { decision == nil ? .thread : .decision }

	/// What the card leads with: the decision's title, else the opening of the comment, else the
	/// object's own name (identical across mentions, so a last resort).
	public var headline: String {
		if let title = decision?.title.trimmed, !title.isEmpty { return title }
		let parts = MentionText.parts(of: mention?.content)
		if !parts.headline.isEmpty { return parts.headline }
		return objectTitle?.trimmed.nonEmpty ?? L10n.tr("Untitled")
	}

	/// Under the headline for a plain mention: whatever the headline did not already use.
	public var body: String {
		decision == nil ? MentionText.parts(of: mention?.content).body : ""
	}

	/// The object's name as context, hidden when the headline already fell back to it.
	public var contextTitle: String? {
		guard let t = objectTitle?.trimmed.nonEmpty, t != headline else { return nil }
		return t
	}
}

// MARK: - Mention text

/// Port of the web's `mentionParts`: a headline is a sentence, not a paragraph.
enum MentionText {
	static let headlineMaxWords = 9

	static func parts(of content: String?) -> (headline: String, body: String) {
		guard let content else { return ("", "") }
		let lines = content.components(separatedBy: "\n")
		guard let leadIndex = lines.firstIndex(where: { !stripMarkdownLead($0).isEmpty }) else {
			return ("", "")
		}
		let lead = stripMarkdownLead(lines[leadIndex])
		let (sentence, rest) = firstSentence(of: lead)
		let headline = capWords(sentence)
		// A capped headline is an excerpt, so the body keeps the whole sentence.
		let under = headline == sentence ? rest : lead
		let body = ([under] + lines[(leadIndex + 1)...])
			.joined(separator: "\n").trimmed
		return (headline, body)
	}

	static func stripMarkdownLead(_ raw: String) -> String {
		var s = Substring(raw.trimmed)
		// "## ", "> ", "- ", "* ", "1. "
		let markers: Set<Character> = ["#", ">", "*", "-"]
		if let first = s.first, markers.contains(first) {
			s = s.drop(while: { markers.contains($0) })
		} else if let dot = s.firstIndex(of: "."), s[s.startIndex..<dot].allSatisfy(\.isNumber),
			dot != s.startIndex
		{
			s = s[s.index(after: dot)...]
		}
		return String(s).trimmed
	}

	static func firstSentence(of line: String) -> (String, String) {
		var index = line.startIndex
		while index < line.endIndex {
			let ch = line[index]
			if ".!?".contains(ch) {
				let next = line.index(after: index)
				if next == line.endIndex || line[next].isWhitespace {
					return (String(line[...index]).trimmed, String(line[next...]).trimmed)
				}
			}
			index = line.index(after: index)
		}
		return (line, "")
	}

	static func capWords(_ value: String) -> String {
		let words = value.split(whereSeparator: \.isWhitespace)
		guard words.count > headlineMaxWords else { return value }
		return words.prefix(headlineMaxWords).joined(separator: " ") + "…"
	}
}

extension String {
	var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
	var nonEmpty: String? { isEmpty ? nil : self }
}
