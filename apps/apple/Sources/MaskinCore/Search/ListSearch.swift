import Foundation

/// The four lists that have their own search field: Chats, Items, Flows and Agents.
public enum ListSearchKind: String, Sendable, CaseIterable {
	case chats, items, flows, agents

	/// The field's placeholder: "Search chats".
	public var placeholder: String {
		switch self {
		case .chats: L10n.tr("Search chats")
		case .items: L10n.tr("Search items")
		case .flows: L10n.tr("Search flows")
		case .agents: L10n.tr("Search agents")
		}
	}

	/// The kind's name for people to read: "chats", "items", "flows", "agents".
	var shownPlural: String {
		switch self {
		case .chats: L10n.tr("chats")
		case .items: L10n.tr("items")
		case .flows: L10n.tr("flows")
		case .agents: L10n.tr("agents")
		}
	}

	var shownSingular: String {
		switch self {
		case .chats: L10n.tr("chat")
		case .items: L10n.tr("item")
		case .flows: L10n.tr("flow")
		case .agents: L10n.tr("agent")
		}
	}

	/// "chats", "items", "flows", "agents".
	public var plural: String { rawValue }
}

/// One value a pill can hold, under a section of the @ menu ("Show: Unread", "Status: Done").
public struct ListSearchOption: Identifiable, Sendable, Equatable, Hashable {
	public var sectionID: String
	public var sectionTitle: String
	/// What the list's own state stores for this value (a status word, a tag, an actor id).
	public var valueID: String
	public var title: String
	/// Set on the options of a people section, so the menu draws an avatar.
	public var person: SearchPerson?

	public var id: String { "\(sectionID):\(valueID)" }

	public init(
		sectionID: String, sectionTitle: String, valueID: String, title: String, person: SearchPerson? = nil
	) {
		self.sectionID = sectionID
		self.sectionTitle = sectionTitle
		self.valueID = valueID
		self.title = title
		self.person = person
	}

	/// The pill this option becomes.
	public var pill: ListSearchPill { ListSearchPill(option: self) }
}

/// One section of the @ menu: a heading and its options.
public struct ListSearchSection: Identifiable, Sendable, Equatable {
	public var id: String
	public var title: String
	public var options: [ListSearchOption]
	/// A section of people and agents: its pill shows the name alone.
	public var isPeople: Bool

	public init(id: String, title: String, values: [(String, String)], isPeople: Bool = false) {
		self.id = id
		self.title = title
		self.isPeople = isPeople
		self.options = values.map {
			ListSearchOption(sectionID: id, sectionTitle: title, valueID: $0.0, title: $0.1)
		}
	}

	/// A people section from the actors the list knows.
	public init(id: String, title: String, people: [SearchPerson]) {
		self.id = id
		self.title = title
		self.isPeople = true
		self.options = people.map {
			ListSearchOption(sectionID: id, sectionTitle: title, valueID: $0.id, title: $0.name, person: $0)
		}
	}
}

/// A filter shown inside the field. It is derived from the list's own state, so a chip and a pill
/// are one thing: pressing either changes the same value.
public struct ListSearchPill: Identifiable, Sendable, Equatable, Hashable {
	public var sectionID: String
	public var valueID: String
	/// "Show: Unread", "Type: Bets", or a person's name alone.
	public var title: String

	public var id: String { "\(sectionID):\(valueID)" }

	public init(sectionID: String, valueID: String, title: String) {
		self.sectionID = sectionID
		self.valueID = valueID
		self.title = title
	}

	public init(option: ListSearchOption) {
		self.init(
			sectionID: option.sectionID, valueID: option.valueID,
			title: option.person == nil ? "\(option.sectionTitle): \(option.title)" : option.title)
	}
}

/// One section of the open menu, already narrowed by what follows the "@".
public struct ListSearchMenuSection: Identifiable, Sendable, Equatable {
	public var id: String
	public var title: String
	public var options: [ListSearchOption]
	/// The muted line that stands in for a section with nothing in it.
	public var emptyLine: String?
}

/// What the @ menu of a list shows for the text typed so far. Pure.
public enum ListSearchMenu {
	/// Most people one section lists at once.
	public static let peopleLimit = SearchMention.menuLimit

	/// The sections for `text`, or nil when no "@word" is being typed at its end. What follows the
	/// "@" narrows every section by the start of a word. Values already in a pill are left out. A
	/// section with nothing for the letters shows one muted line; sections that were empty to begin
	/// with are left out.
	public static func make(
		for text: String, catalog: [ListSearchSection], picked: [ListSearchPill]
	) -> [ListSearchMenuSection]? {
		guard let typed = SearchMention.fragment(in: text) else { return nil }
		let needle = typed.trimmingCharacters(in: .whitespaces).lowercased()
		let taken = Set(picked.map(\.id))
		var out: [ListSearchMenuSection] = []
		for section in catalog {
			let free = section.options.filter { !taken.contains($0.id) }
			guard !free.isEmpty else { continue }
			var hits = free.filter { needle.isEmpty || startsAWord($0.title, with: needle) }
			if section.isPeople {
				hits.sort { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
				hits = Array(hits.prefix(peopleLimit))
			}
			let line: String? =
				hits.isEmpty && !needle.isEmpty
				? L10n.tr(
					"Nothing in {{section}} starts with \u{201C}@{{needle}}\u{201D}.",
					["section": section.title.lowercased(), "needle": needle]) : nil
			out.append(ListSearchMenuSection(id: section.id, title: section.title, options: hits, emptyLine: line))
		}
		return out
	}

	/// The text with the "@word" removed once an option is picked for it.
	public static func textAfterPicking(_ text: String) -> String {
		SearchMention.removingFragment(from: text)
	}

	/// True when a word of `text` starts with `needle` (lower case).
	static func startsAWord(_ text: String, with needle: String) -> Bool {
		text.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).contains { $0.hasPrefix(needle) }
	}
}

/// The words around a list's search, the same on all four lists. Pure.
public enum ListSearchCopy {
	/// "5 chats" with nothing typed, "2 of 6 items" with words or pills.
	public static func countLine(kind: ListSearchKind, shown: Int, total: Int, narrowed: Bool) -> String {
		if !narrowed { return L10n.tr("{{shown}} {{noun}}", ["shown": String(shown), "noun": noun(kind, shown)]) }
		return L10n.tr(
			"{{shown}} of {{total}} {{noun}}",
			["shown": String(shown), "total": String(total), "noun": noun(kind, total)])
	}

	/// "chat" for one, "chats" for the rest.
	private static func noun(_ kind: ListSearchKind, _ count: Int) -> String {
		count == 1 ? kind.shownSingular : kind.shownPlural
	}

	/// "No chats match “xy”", or "No chats match these filters" when only pills are on.
	public static func emptyTitle(kind: ListSearchKind, words: String) -> String {
		let typed = words.trimmingCharacters(in: .whitespacesAndNewlines)
		return typed.isEmpty
			? L10n.tr("No {{kind}} match these filters", ["kind": kind.shownPlural])
			: L10n.tr("No {{kind}} match \u{201C}{{words}}\u{201D}", ["kind": kind.shownPlural, "words": typed])
	}

	public static var emptyMessage: String {
		L10n.tr(
			"Check the spelling, use fewer words or clear the filters. Search everything looks in chats, flows, items and people.")
	}

	public static var handoffSubtitle: String {
		L10n.tr("Chats, flows, items and people, with the filters of the Search page")
	}

	/// "Search everything for “words”", or "Search everything" with pills alone.
	public static func handoffTitle(words: String) -> String {
		let typed = words.trimmingCharacters(in: .whitespacesAndNewlines)
		return typed.isEmpty
			? L10n.tr("Search everything") : L10n.tr("Search everything for \u{201C}{{words}}\u{201D}", ["words": typed])
	}

}

/// The Chats list's pills as the filter words the server search reads (`is:`, `team:`, `with:`).
public enum ChatListSearchQuery {
	/// The values the Show section offers: the chips plus Archived.
	public static var showValues: [(String, String)] {
		[
			("unread", L10n.tr("Unread")), ("working", L10n.tr("Working")), ("later", L10n.tr("Later")),
			("archived", L10n.tr("Archived")),
		]
	}

	/// The operator word for one pill: `is:unread`, `team:"Sales"`, `with:"Ada"`.
	public static func operatorWord(for pill: ListSearchPill) -> String? {
		switch pill.sectionID {
		case "show": "is:\(pill.valueID)"
		case "team": "team:\"\(pill.valueID.replacingOccurrences(of: "\"", with: ""))\""
		case "with": "with:\"\(pill.title.replacingOccurrences(of: "\"", with: ""))\""
		default: nil
		}
	}

	/// What goes to the server: the typed words and the pills' operators. With no words and no
	/// pill other than a Show chip, it is empty and the grouped list keeps its own chips.
	public static func compose(words: String, pills: [ListSearchPill]) -> String {
		let typed = words.trimmingCharacters(in: .whitespacesAndNewlines)
		let onlyChips = pills.allSatisfy { $0.sectionID == "show" && $0.valueID != "archived" }
		if typed.isEmpty, onlyChips { return "" }
		return ([typed] + pills.compactMap(operatorWord)).filter { !$0.isEmpty }.joined(separator: " ")
	}

	/// The typed words left once the `is:`, `team:` and `with:` filter words are taken out.
	public static func words(in query: String) -> String {
		query.replacingOccurrences(
			of: "\\b(is|team|with):(\"[^\"]*\"|\\S+)", with: "", options: [.regularExpression, .caseInsensitive]
		)
		.split(whereSeparator: \.isWhitespace).joined(separator: " ")
	}
}
