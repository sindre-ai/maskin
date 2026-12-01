import Foundation

/// A titled group of rows in the @ picker.
public struct MentionSection: Equatable, Sendable {
	public var title: String?
	public var people: [MentionPerson]

	public init(title: String?, people: [MentionPerson]) {
		self.title = title
		self.people = people
	}
}

/// How the redesigned pickers (flag chat-header-threads) group and word their rows. The @ picker
/// has sections only while nothing is typed; typing collapses them into one ranked list.
public enum PickerSections {
	/// "In this chat" then "Everyone" while the query is empty and both groups have someone; one
	/// untitled list otherwise. The order inside a group is the roster's.
	public static func mentions(
		_ people: [MentionPerson], inConversation: Set<String>, query: String
	) -> [MentionSection] {
		guard !people.isEmpty else { return [] }
		guard query.isEmpty else { return [MentionSection(title: nil, people: people)] }
		let here = people.filter { inConversation.contains($0.id) }
		let rest = people.filter { !inConversation.contains($0.id) }
		guard !here.isEmpty, !rest.isEmpty else { return [MentionSection(title: nil, people: people)] }
		return [
			MentionSection(title: "In this chat", people: here),
			MentionSection(title: "Everyone", people: rest),
		]
	}

	/// What the @ picker says when nothing matches. It names the query and does not say "agent".
	public static func noMentionMatch(query: String) -> String {
		query.isEmpty ? "No one to mention" : "No one matches \u{201C}\(query)\u{201D}"
	}

	/// What the : picker says when no emoji matches.
	public static func noEmojiMatch(query: String) -> String {
		query.isEmpty ? "No emoji" : "No emoji matches \u{201C}\(query)\u{201D}"
	}
}
