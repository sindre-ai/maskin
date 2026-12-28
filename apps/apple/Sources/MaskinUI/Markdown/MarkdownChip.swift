import SwiftUI

/// The pure rules for an object chip inside a sentence: the short name it shows and the status ring
/// that follows it (native spec, Chip).
public enum MarkdownChip {
	/// Titles longer than this are cut.
	static let nameLimit = 90
	/// A cut lands on a space only if that space is past this point; otherwise it cuts at the limit.
	static let nameFloor = 60

	/// What a chip calls an object. Only the text before a long dash with a space each side shows
	/// ("David Harboe — Norlix (CTO)" is "David Harboe"); a title over 90 characters is cut at the last
	/// space before 90 if that is past 60, and ends with an ellipsis. The full title is in the sheet.
	public static func shortName(_ title: String) -> String {
		var name = title.trimmingCharacters(in: .whitespacesAndNewlines)
		if let dash = name.range(of: " \u{2014} ") {
			let before = name[..<dash.lowerBound].trimmingCharacters(in: .whitespaces)
			if !before.isEmpty { name = before }
		}
		guard name.count > nameLimit else { return name }
		let head = String(name.prefix(nameLimit))
		var cut = head
		if let space = head.lastIndex(of: " "), head.distance(from: head.startIndex, to: space) > nameFloor {
			cut = String(head[..<space])
		}
		return cut.trimmingCharacters(in: .whitespaces) + "\u{2026}"
	}

	/// Where the object's status stands, for the ring after the name. Nil when the object has no
	/// status: no ring. The stage rule is the web's (`StatusStage`); no tone carries the status.
	public static func statusStage(for status: String?) -> StatusStage? {
		guard let status = status?.trimmingCharacters(in: .whitespaces), !status.isEmpty else { return nil }
		return StatusStage(status: status)
	}
}
