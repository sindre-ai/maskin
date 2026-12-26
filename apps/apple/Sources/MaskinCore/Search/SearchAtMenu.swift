import Foundation

/// One row of the "Search in" section of the @ menu: a group of results, or one item type.
public struct SearchAtOption: Identifiable, Sendable, Equatable {
	public enum Pick: Sendable, Equatable {
		/// A group: Chats, Flows, Agents, People, Items, Automations, Files.
		case scope(SearchScope)
		/// One item type (`bet`, `task`, `insight`), under Items.
		case itemType(String)
		/// One kind of file (images, pages, documents), under Files.
		case fileKind(SearchFileKind)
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
		case .fileKind(let kind): "kind:\(kind.rawValue)"
		}
	}

	public init(pick: Pick, title: String, alias: String, hint: String) {
		self.pick = pick
		self.title = title
		self.alias = alias
		self.hint = hint
	}
}

/// A filter that lives as a pill in the search field: a group, one item type, one kind of file, or
/// a person.
public enum SearchToken: Identifiable, Sendable, Equatable, Hashable {
	case scope(SearchScope)
	case itemType(String)
	case fileKind(SearchFileKind)
	case person(SearchPerson)

	public var id: String {
		switch self {
		case .scope(let scope): "scope:\(scope.rawValue)"
		case .itemType(let type): "type:\(type)"
		case .fileKind(let kind): "kind:\(kind.rawValue)"
		case .person(let person): "person:\(person.id)"
		}
	}

	/// "Type: Chats", "Type: Bets", or the person's name.
	public var title: String {
		switch self {
		case .scope(let scope): L10n.tr("Type: {{type}}", ["type": scope.title])
		case .itemType(let type): L10n.tr("Type: {{type}}", ["type": SearchAtMenu.plural(of: type)])
		case .fileKind(let kind): L10n.tr("Type: {{type}}", ["type": kind.title])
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

	/// The kinds of file the menu offers once the letters after the "@" start them, as on the web.
	private static var fileKindOptions: [SearchAtOption] {
		[
			SearchAtOption(pick: .fileKind(.image), title: L10n.tr("Images"), alias: "@image", hint: "PNG, JPG, SVG, GIF"),
			SearchAtOption(pick: .fileKind(.html), title: L10n.tr("Pages"), alias: "@html", hint: L10n.tr("HTML files")),
			SearchAtOption(
				pick: .fileKind(.document), title: L10n.tr("Documents"), alias: "@pdf", hint: "PDF, Word, Markdown"),
		]
	}

	/// The groups in the web's order, each with its alias and hint.
	private static var groupOptions: [SearchAtOption] {
		[
			SearchAtOption(
				pick: .scope(.team), title: L10n.tr("Chats"), alias: "@chat", hint: L10n.tr("Search only chats")),
			SearchAtOption(
				pick: .scope(.flows), title: L10n.tr("Flows"), alias: "@flow", hint: L10n.tr("Search only flows")),
			SearchAtOption(
				pick: .scope(.agents), title: L10n.tr("Agents"), alias: "@agent", hint: L10n.tr("Search only agents")),
			SearchAtOption(
				pick: .scope(.people), title: L10n.tr("People"), alias: "@person", hint: L10n.tr("Search only people")),
			SearchAtOption(
				pick: .scope(.objects), title: L10n.tr("Items"), alias: "@item", hint: L10n.tr("Bets, tasks, insights")),
			SearchAtOption(
				pick: .scope(.automations), title: L10n.tr("Automations"), alias: "@automation",
				hint: L10n.tr("Search only automations")),
			SearchAtOption(
				pick: .scope(.files), title: L10n.tr("Files"), alias: "@file", hint: L10n.tr("Pages, images, documents")),
		]
	}

	/// "bet" gives "Bets", "insight" gives "Insights".
	static func plural(of type: String) -> String {
		let word = type.replacingOccurrences(of: "_", with: " ")
		let title: String = (word.prefix(1).uppercased() + word.dropFirst()) + "s"
		return L10n.tr(title)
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
		scopes: Set<SearchScope> = [], objectType: String? = nil, fileKind: SearchFileKind? = nil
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
							pick: .itemType(type), title: title, alias: "@\(type)", hint: L10n.tr("Search only {{title}}", ["title": title.lowercased()])))
				}
			}
		}
		// File kinds the same way: only once typed, and not the one already picked.
		if !needle.isEmpty {
			for option in fileKindOptions {
				guard case .fileKind(let kind) = option.pick, kind != fileKind else { continue }
				if startsAWord(option.title, with: needle) || startsAWord(String(option.alias.dropFirst()), with: needle) {
					options.append(option)
				}
			}
		}
		let others = SearchMention.suggestions(for: text, in: people, excluding: picked)
		return SearchAtMenu(
			typeOptions: options, people: others,
			typeEmptyLine: options.isEmpty && !needle.isEmpty ? L10n.tr("No type starts with \u{201C}@{{needle}}\u{201D}.", ["needle": needle]) : nil,
			peopleEmptyLine: others.isEmpty && !needle.isEmpty ? L10n.tr("Nobody named \u{201C}{{needle}}\u{201D}.", ["needle": needle]) : nil)
	}
}
