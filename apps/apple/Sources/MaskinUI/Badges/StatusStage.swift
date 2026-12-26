import MaskinDesign
import SwiftUI

/// Where a status stands, for the status ring. A port of `statusStage` in
/// `apps/web/src/lib/constants.ts`: the same word lists, the same order, the same fall-back to
/// `.unknown` for a workspace's own statuses. `StatusStageTests` checks it against the web test.
public enum StatusStage: String, Sendable, Equatable, CaseIterable {
	case todo, define, progress, review, done, cancelled, blocked, archived, unknown

	/// The word lists of the web `STAGE_STATUSES`, in its order: the first list that holds the
	/// status wins.
	private static let table: [(StatusStage, Set<String>)] = [
		(.done, ["done", "completed", "complete", "validated", "succeeded", "closed", "shipped", "merged"]),
		(.review, ["in_review", "review", "reviewing", "ready_for_review", "live", "scored"]),
		(.progress, ["in_progress", "active", "processing", "running", "working", "testing", "supervised"]),
		(.cancelled, ["cancelled", "canceled", "discarded", "failed", "rejected", "abandoned"]),
		(.blocked, ["blocked", "paused", "parked", "on_hold", "at_risk", "stalled"]),
		(.archived, ["archived"]),
		(.define, ["define", "pilot"]),
		(
			.todo,
			[
				"backlog", "todo", "to_do", "new", "draft", "proposed", "opportunity", "open", "queued",
				"pending", "planned", "triage", "clustered", "signal",
			]
		),
	]

	public init(status: String) {
		// Lower-cased, each run of spaces and hyphens turned into one underscore (the web's
		// `.replace(/[\s-]+/g, '_')`).
		var key = ""
		var inRun = false
		for character in status.lowercased() {
			if character == "-" || character.isWhitespace {
				if !inRun { key.append("_") }
				inRun = true
			} else {
				key.append(character)
				inRun = false
			}
		}
		self = Self.table.first { $0.1.contains(key) }?.0 ?? .unknown
	}

	/// Drawn in ink once the work has started; in the warning colour when it is held up; muted
	/// otherwise. Never a status tone. Same split as the web ring.
	public var color: Color {
		switch self {
		case .blocked: MaskinColor.warning
		case .define, .progress, .review, .done: MaskinColor.ink
		case .todo, .cancelled, .archived, .unknown: MaskinColor.ink4
		}
	}

	/// The ring as one text character, for the object chip inside a sentence, where a run of text
	/// cannot hold a view. It follows the same stages as `StatusRing`: dotted for not started, a
	/// quarter, half and three quarters filled, solid for done, a cross for cancelled, a pause mark
	/// for blocked, a dash for archived, a plain ring when the stage is unknown.
	public var chipGlyph: String {
		switch self {
		case .todo: "\u{25CC}"
		case .define: "\u{25D4}"
		case .progress: "\u{25D1}"
		case .review: "\u{25D5}"
		case .done: "\u{25CF}"
		case .cancelled: "\u{2297}"
		case .blocked: "\u{2016}"
		case .archived: "\u{2296}"
		case .unknown: "\u{25CB}"
		}
	}
}
