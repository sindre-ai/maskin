import Foundation

/// The one chip a card can carry that says why it sits where it does ("Holding up Forge", "Due
/// 15 Oct", "Asked 2 days ago"). Order is Blocking work now, then Due soon, then When you have a minute.
public struct ForYouUrgency: Equatable, Sendable {
	public enum Kind: Sendable, Equatable { case blocking, due, waiting }

	public var kind: Kind
	public var text: String

	/// 0 blocking, 1 due, 2 waiting, 3 no chip (callers use `rank(of:)` for the last).
	public var rank: Int {
		switch kind {
		case .blocking: 0
		case .due: 1
		case .waiting: 2
		}
	}

	/// What a card shows of the chip. A plain wait shows no words: the card's own "Chief of Staff \u{00B7} 2d ago"
	/// already says how long it has sat, so only the aging dot stays. Blocking and due keep their words.
	public var shownText: String? { kind == .waiting ? nil : text }

	/// Blocking and due are the signal colour; a plain wait is neutral.
	public var isHot: Bool { kind != .waiting }

	/// The "Asked 2 days ago" chip already says how long the card has sat, so the line beside it leaves the age out.
	public var statesAge: Bool { kind == .waiting }

	public static let noChipRank = 3

	public static func rank(of urgency: ForYouUrgency?) -> Int { urgency?.rank ?? noChipRank }

	/// The chip for a card, or nil. `agent` is the one who raised it, named in "Blocking {agent}".
	/// Only what the data carries: the object's `blocked` status, a "due 15 Oct" in the agent's own
	/// words, and how long the card has waited.
	/// `dueDates` is the store's memory of what each card's text held, so a rebuild of the feed does
	/// not search every card's text again (Sentry MASKIN-IOS-10).
	public static func make(
		for card: ForYouCard, agent: String?, now: Date = Date(), dueDates: ForYouDueDateCache? = nil
	) -> ForYouUrgency? {
		if let blocking = blocking(for: card, agent: agent) { return blocking }
		let text = [card.decision?.summary, card.decision?.ask, card.mention?.content]
			.compactMap { $0 }.joined(separator: " ")
		let due: String?
		if let dueDates { due = dueDates.dueDate(for: card.id, in: text) } else { due = dueDate(in: text) }
		if let due { return ForYouUrgency(kind: .due, text: L10n.tr("Due {{date}}", ["date": due])) }
		if let waited = ForYouFormat.waitingNote(since: card.latestActivityAt, now: now) {
			return ForYouUrgency(kind: .waiting, text: waited)
		}
		return nil
	}

	/// The blocking chip alone: a status check, with none of the text scanning `make` does after it.
	/// The filter pills count cards on every render and only need to know which are blocking.
	static func blocking(for card: ForYouCard, agent: String?) -> ForYouUrgency? {
		card.status?.lowercased() == "blocked"
			? ForYouUrgency(
				kind: .blocking,
				text: agent.map { L10n.tr("Holding up {{name}}", ["name": $0]) } ?? L10n.tr("Holding up work")) : nil
	}

	/// "due 15 Oct" in free text, matched the way the design matches it.
	static func dueDate(in text: String) -> String? {
		// Most text has no "due" at all. A plain literal search is far cheaper than the regex pass,
		// and every match of the pattern holds "ue ", so nothing it would find is skipped.
		guard text.range(of: "ue ", options: .literal) != nil,
			let range = text.range(of: #"[Dd]ue (\d{1,2} [A-Z][a-z]{2})\b"#, options: .regularExpression)
		else { return nil }
		return String(text[range].dropFirst(4))
	}
}

/// What `ForYouUrgency.dueDate(in:)` found in each card's text, kept while the text stays the same.
/// The feed is rebuilt on every change to a card, a decision or a deferral, and each build used to
/// search every card's text again on the main thread. Held by the store, which is main-actor.
public final class ForYouDueDateCache {
	private var found: [String: (text: String, due: String?)] = [:]
	/// How many times a text was actually searched. Tests use it to prove a rebuild reuses the answer.
	private(set) var searchCount = 0
	/// Cards come and go, so the memory is cleared rather than grown without bound.
	private static let limit = 500

	public init() {}

	func dueDate(for id: String, in text: String) -> String? {
		if let hit = found[id], hit.text == text { return hit.due }
		searchCount += 1
		let due = ForYouUrgency.dueDate(in: text)
		if found.count >= Self.limit { found.removeAll() }
		found[id] = (text, due)
		return due
	}
}

/// What the reader is triaging by: the kind of ask, not the kind of object.
public enum ForYouIntent: String, Sendable, Codable, CaseIterable {
	/// The agent authored options and wants a call.
	case approvals
	/// A plain mention that needs an answer.
	case questions
	/// The object is blocked on a human.
	case blocking

	public var label: String {
		switch self {
		case .approvals: L10n.tr("Approvals")
		case .questions: L10n.tr("Questions")
		case .blocking: L10n.tr("Blocking")
		}
	}

	public func matches(_ card: ForYouCard, urgency: ForYouUrgency?) -> Bool {
		switch self {
		case .approvals: card.kind == .decision
		case .questions: card.kind == .thread
		case .blocking: urgency?.kind == .blocking
		}
	}
}

public enum ForYouFormat {
	/// The "held 3d" note the widgets show: how long a card that still needs a person has sat.
	/// Nothing is said until it has waited a full day.
	public static func heldNote(since date: Date?, now: Date = Date()) -> String? {
		guard let date else { return nil }
		let days = Int(now.timeIntervalSince(date) / 86_400)
		if days < 1 { return nil }
		if days >= 7 { return L10n.tr("held 7d+") }
		return L10n.tr("held {{days}}d", ["days": String(days)])
	}

	/// "Asked 2 days ago": a card that has sat for two full days. Nothing earlier, so a fresh ask has no chip.
	public static func waitingNote(since date: Date?, now: Date = Date()) -> String? {
		guard let date else { return nil }
		let days = Int(now.timeIntervalSince(date) / 86_400)
		if days < 2 { return nil }
		if days >= 7 { return L10n.tr("Asked over a week ago") }
		return L10n.tr("Asked {{days}} days ago", ["days": String(days)])
	}
}
