import MaskinDesign
import SwiftUI

/// Maps an object/session status string to its badge colours and label, mirroring
/// `statusColors` / `statusLabel` in `apps/web/src/lib/constants.ts`.
public enum MaskinStatus {
	/// Statuses that borrow another status's colours (web `statusColors` aliases).
	static let aliases: [String: String] = [
		"at-risk": "at_risk",
		"queued": "processing",
		"pending": "processing",
		"starting": "processing",
		"snapshotting": "processing",
		"running": "active",
		"waiting_for_input": "blocked",
		"timeout": "failed",
		"paid": "succeeded",
		"inactive": "parked",
		"past_due": "at_risk",
		"declined": "failed",
		"canceled": "discarded",
	]

	/// Neutral pair for statuses the product does not know (workspace-custom statuses).
	public static let fallback = MaskinColorPair(bg: MaskinColor.surfaceAlt, fg: MaskinColor.ink4)

	/// The token key a status resolves to, or nil when it has no dedicated colours.
	public static func tokenKey(for status: String) -> String? {
		let key = aliases[status] ?? status
		return MaskinStatusPalette.all[key] != nil ? key : nil
	}

	/// How a status is drawn, which comes from its category (`StatusCategory` in MaskinCore, handoff
	/// 1E), never its name: Patina for what is under way or wants the person, grey for backlog and
	/// cancelled, ink for done. Never green, amber or blue. MaskinUI cannot see MaskinCore, so the
	/// key sets here mirror its table; `StatusCategoryVisualsTests` keeps the two in step.
	public enum Tone: Sendable, Equatable { case grey, patina, ink }

	static let patinaKeys: Set<String> = [
		"in_progress", "active", "live", "processing", "clustered", "in_review", "waiting_for_input",
		"blocked", "started",
	]
	static let inkKeys: Set<String> = ["done", "completed", "validated", "succeeded", "scored", "paid"]
	/// Failure and risk read in the warning colour (the one allowed non-Patina signal), on a grey fill.
	static let alertKeys: Set<String> = ["failed", "at_risk", "breached"]

	/// The tone of a status key (after aliases). Unknown keys are grey.
	public static func tone(for status: String) -> Tone {
		if patinaKeys.contains(status) { return .patina }
		let key = aliases[status] ?? status
		if patinaKeys.contains(key) { return .patina }
		if inkKeys.contains(key) { return .ink }
		return .grey
	}

	public static let alert = MaskinColorPair(bg: MaskinColor.surfaceAlt, fg: MaskinColor.warningStrong)
	public static let patina = MaskinColorPair(bg: MaskinColor.sigTint, fg: MaskinColor.sigInk)
	public static let done = MaskinColorPair(bg: MaskinColor.doneBg, fg: MaskinColor.doneFg)

	public static func colors(for status: String) -> MaskinColorPair {
		let key = aliases[status] ?? status
		if alertKeys.contains(key), !patinaKeys.contains(status) {
			return alert
		}
		switch tone(for: status) {
		case .patina: return patina
		case .ink: return done
		case .grey: return fallback
		}
	}

	/// Human label: "in_progress" → "in progress", with the product's special cases.
	public static func label(for status: String) -> String {
		switch status {
		case "todo": MaskinWording.tr("To do")
		case "in_progress": MaskinWording.tr("In progress")
		case "in_review": MaskinWording.tr("In review")
		case "waiting_for_input": MaskinWording.tr("Needs you")
		// Known status words are in the catalog in lower case; anything else comes back as it is.
		default: MaskinWording.tr(status.replacingOccurrences(of: "_", with: " "))
		}
	}

	/// Sentence-cased label for the bare-word presentation ("Blocked", "In review").
	public static func sentenceLabel(for status: String) -> String {
		let label = label(for: status)
		return label.prefix(1).uppercased() + label.dropFirst()
	}
}

/// Maps an object type to badge colours and an SF Symbol, mirroring `typeColors` / `typeIcons`.
/// Type tags are neutral; only the type DOT keeps its hue (the documented colour exception).
public enum MaskinObjectType {
	public static let fallback = MaskinColorPair(bg: MaskinColor.surfaceAlt, fg: MaskinColor.ink3)

	/// The hue of a type's dot: Doc, Insight and Bet keep theirs; other types, Task included, are grey
	/// (the web task badge uses the same grey text colour).
	public static func dotColor(for type: String) -> Color {
		switch type {
		case "doc", "document", "knowledge": MaskinColor.objDoc
		case "insight": MaskinColor.objInsight
		case "bet": MaskinColor.objBet
		default: MaskinColor.ink5
		}
	}

	public static func tokenKey(for type: String) -> String? {
		MaskinTypePalette.all[type] != nil ? type : nil
	}

	public static func colors(for type: String) -> MaskinColorPair {
		fallback
	}

	/// The type colour pair a chat card tile and a chip glyph wear, as the web does (`typeColors`):
	/// insight, bet, task, file, conversation and session have one. Every other type has none and
	/// keeps the neutral tile.
	public static func typePair(for type: String) -> MaskinColorPair? {
		MaskinTypePalette.all[type]
	}

	/// The glyph's colour on a chip: the type's foreground, or the muted ink a type with no pair has.
	public static func chipGlyphColor(for type: String) -> Color {
		typePair(for: type)?.fg ?? MaskinColor.ink5
	}

	/// The type glyph as one text character, for the object chip inside a sentence, where a run of
	/// text cannot hold an SF Symbol. The nearest plain character to each symbol in `symbol(for:)`;
	/// a type with no symbol of its own gets the dot the chip used before.
	public static func chipGlyph(for type: String) -> String {
		switch canonical(type) {
		case "insight": "\u{2726}"
		case "bet": "\u{25CE}"
		case "task": "\u{2611}\u{FE0E}"
		case "knowledge", "doc", "document", "file": "\u{25A4}"
		case "conversation": "\u{25E0}"
		case "session": "\u{25A3}"
		default: "\u{25CF}"
		}
	}

	/// SF Symbol for built-in types; nil for module / custom types (callers show an initial).
	/// Handoff `specs/8-Objects.md` → Object types.
	public static func symbol(for type: String) -> String? {
		switch canonical(type) {
		case "insight": "lightbulb"
		case "bet": "target"
		case "task": "checkmark.square"
		case "knowledge": "book.closed"
		case "doc", "document", "file": "doc.text"
		case "person": "person"
		case "company": "building.2"
		case "article": "newspaper"
		case "meeting": "calendar"
		case "conversation": "bubble.left"
		case "session": "shippingbox"
		default: nil
		}
	}

	/// The glyph every type gets: the symbol above, or `square` for a type the product does not
	/// know. Use this in rows, tabs and tiles.
	public static func glyph(for type: String) -> String { symbol(for: type) ?? "square" }

	/// Older data says "account" where the product now says "company".
	public static func canonical(_ type: String) -> String {
		type == "account" ? "company" : type
	}

	/// Display order for type tabs and the Go to grid. Types not listed sort after these,
	/// alphabetically by display name. Mirrors `ObjectTypeCatalog` in MaskinCore.
	public static let order: [String] = [
		"bet", "insight", "task", "knowledge", "doc", "person", "company", "article", "meeting",
	]

	/// Plural label for a tab or count ("Bets", "People"); falls back to the workspace display
	/// name, or the raw key, with a plain "s".
	public static func pluralLabel(for type: String, displayName: String? = nil) -> String {
		switch canonical(type) {
		case "bet": return MaskinWording.tr("Bets")
		case "insight": return MaskinWording.tr("Insights")
		case "task": return MaskinWording.tr("Tasks")
		case "knowledge": return MaskinWording.tr("Knowledge")
		case "doc", "document", "file": return MaskinWording.tr("Docs")
		case "person": return MaskinWording.tr("People")
		case "company": return MaskinWording.tr("Companies")
		case "article": return MaskinWording.tr("Articles")
		case "meeting": return MaskinWording.tr("Meetings")
		default:
			let base = displayName ?? type.replacingOccurrences(of: "_", with: " ").capitalized
			return base.hasSuffix("s") ? base : base + "s"
		}
	}

	/// Sorts type keys into the product order, then the rest alphabetically by label.
	public static func sorted(_ types: [String], displayName: (String) -> String? = { _ in nil })
		-> [String]
	{
		types.sorted { a, b in
			let ia = order.firstIndex(of: canonical(a))
			let ib = order.firstIndex(of: canonical(b))
			switch (ia, ib) {
			case let (x?, y?): return x < y
			case (.some, .none): return true
			case (.none, .some): return false
			case (.none, .none):
				return pluralLabel(for: a, displayName: displayName(a))
					.localizedCaseInsensitiveCompare(pluralLabel(for: b, displayName: displayName(b)))
					== .orderedAscending
			}
		}
	}
}
