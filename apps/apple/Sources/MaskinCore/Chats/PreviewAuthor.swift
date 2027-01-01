import Foundation

/// How two names are compared when deciding whether a preview would only repeat the row title.
/// The web twin is `sameName` in `apps/web/src/lib/conversation-snippet.ts`. Both do the same
/// steps in the same order and share their test cases: trim, decompose (NFD), drop combining
/// marks, upper-case then lower-case (so ß meets "SS" and İ meets "i").
public enum NameMatch {
	public static func folded(_ name: String) -> String {
		let decomposed = name.trimmingCharacters(in: .whitespacesAndNewlines).decomposedStringWithCanonicalMapping
		var bare = String.UnicodeScalarView()
		for scalar in decomposed.unicodeScalars {
			switch scalar.properties.generalCategory {
			case .nonspacingMark, .spacingMark, .enclosingMark: continue
			default: bare.append(scalar)
			}
		}
		return String(bare).uppercased().lowercased()
	}

	public static func same(_ a: String, _ b: String) -> Bool { folded(a) == folded(b) }
}

extension ConversationSummary {
	/// The "Name: " (or "You: ") that leads a preview line, or nil when the row should not say who
	/// wrote it. The one place this is decided: every iOS preview calls it, with the title *that
	/// row displays* (a team-list row shows the other person's name, a sub-row shows `title`).
	///
	/// The name is dropped when it would repeat the displayed title, in a direct chat or a group
	/// alike ("Outreach: ..." under a chat called Outreach says nothing the title does not).
	/// Any other name stays: attribution is the harmless side to err on.
	public func snippetAuthorLead(displayedTitle: String, me: String?) -> String? {
		if let me, let author = snippetActorID, author == me { return L10n.tr("You: ") }
		guard let who = snippetActorName?.trimmingCharacters(in: .whitespacesAndNewlines), !who.isEmpty else {
			return nil
		}
		return NameMatch.same(who, displayedTitle) ? nil : "\(who): "
	}
}
