import Foundation

/// One row of the "Search in" section of the @ menu: a group of results, or one item type.
public struct SearchAtOption: Identifiable, Sendable, Equatable {
	public enum Pick: Sendable, Equatable {
		/// A group: Chats, Flows, Agents, People, Items, Automations, Files.
		case scope(SearchScope)
		/// One item type (`bet`, `task`, `insight`), under Items.
		case itemType(String)
	}

	public var pick: Pick
	/// "Chats", "Bets".
	public var title: String
	/// "@chat", "@bet".
	public var alias: String
	/// The grey line under the title ("Search only chats").
	public var hint: String

	public var id: String {
		switch pick {
		case .scope(let scope): "scope:\(scope.rawValue)"
		case .itemType(let type): "type:\(type)"
		}
	}

	public init(pick: Pick, title: String, alias: String, hint: String) {
		self.pick = pick
		self.title = title
		self.alias = alias
		self.hint = hint
	}
}

/// A filter that lives as a pill in the search field: a group, one item type, or a person.
public enum SearchToken: Identifiable, Sendable, Equatable, Hashable {
	case scope(SearchScope)
	case itemType(String)
	case person(SearchPerson)

	public var id: String {
		switch self {
		case .scope(let scope): "scope:\(scope.rawValue)"
		case .itemType(let type): "type:\(type)"
		case .person(let person): "person:\(person.id)"
		}
	}

	/// "Type: Chats", "Type: Bets", or the person's name.
	public var title: String {
		switch self {
		case .scope(let scope): "Type: \(scope.title)"
		case .itemType(let type): "Type: \(SearchAtMenu.plural(of: type))"
		case .person(let person): person.name
		}
	}
}

/// What the @ menu shows for the text typed so far: the two sections of the web menu, "Search in"
/// and "Only chats with". Pure.
public struct SearchAtMenu: Sendable, Equatable {
	/// "Search in", filtered by what follows the "@".
	public var typeOptions: [SearchAtOption]
	/// "Only chats with", filtered the same way.
	public var people: [SearchPerson]
	/// The muted line that replaces an empty "Search in" section.
	public var typeEmptyLine: String?
	/// The muted line that replaces an empty "Only chats with" section.
	public var peopleEmptyLine: String?

	/// The item types the menu offers once the letters after the "@" start them.
	static let itemTypes = ["bet", "task", "insight"]

	/// The groups in the web's order, each with its alias and hint.
	private static let groupOptions: [SearchAtOption] = [
		SearchAtOption(pick: .scope(.team), title: "Chats", alias: "@chat", hint: "Search only chats"),
		SearchAtOption(pick: .scope(.flows), title: "Flows", alias: "@flow", hint: "Search only flows"),
		SearchAtOption(pick: .scope(.agents), title: "Agents", alias: "@agent", hint: "Search only agents"),
		SearchAtOption(pick: .scope(.people), title: "People", alias: "@person", hint: "Search only people"),
		SearchAtOption(pick: .scope(.objects), title: "Items", alias: "@item", hint: "Bets, tasks, insights"),
		SearchAtOption(
			pick: .scope(.automations), title: "Automations", alias: "@automation", hint: "Search only automations"),
		SearchAtOption(pick: .scope(.files), title: "Files", alias: "@file", hint: "Pages, images, documents"),
	]

	/// "bet" gives "Bets", "insight" gives "Insights".
	static func plural(of type: String) -> String {
		let word = type.replacingOccurrences(of: "_", with: " ")
		return (word.prefix(1).uppercased() + word.dropFirst()) + "s"
	}

	/// True when a word of `text` starts with `needle` (both lower case).
	private static func startsAWord(_ text: String, with needle: String) -> Bool {
		text.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).contains {
			$0.hasPrefix(needle)
		}
	}

	/// The menu for `text`, or nil when no "@word" is being typed at its end. Groups and types
	/// already chosen are left out, as are people already picked.
	public static func make(
		for text: String, people: [SearchPerson], excluding picked: [SearchPerson],
		scopes: Set<SearchScope> = [], objectType: String? = nil
	) -> SearchAtMenu? {
		guard let typed = SearchMention.fragment(in: text) else { return nil }
		let needle = typed.trimmingCharacters(in: .whitespaces).lowercased()
		var options = groupOptions.filter { option in
			guard case .scope(let scope) = option.pick, !scopes.contains(scope) else { return false }
			return needle.isEmpty || startsAWord(option.title, with: needle)
				|| startsAWord(String(option.alias.dropFirst()), with: needle)
		}
		// Item types only show once something typed after the "@" starts them.
		if !needle.isEmpty {
			for type in itemTypes where type != objectType {
				let title = plural(of: type)
				if startsAWord(title, with: needle) || startsAWord(type, with: needle) {
					options.append(
						SearchAtOption(
							pick: .itemType(type), title: title, alias: "@\(type)", hint: "Search only \(title.lowercased())"))
				}
			}
		}
		let others = SearchMention.suggestions(for: text, in: people, excluding: picked)
		return SearchAtMenu(
			typeOptions: options, people: others,
			typeEmptyLine: options.isEmpty && !needle.isEmpty ? "No type starts with \u{201C}@\(needle)\u{201D}." : nil,
			peopleEmptyLine: others.isEmpty && !needle.isEmpty ? "Nobody named \u{201C}\(needle)\u{201D}." : nil)
	}
}
