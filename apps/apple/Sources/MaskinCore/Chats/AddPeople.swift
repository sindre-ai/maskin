import Foundation

/// What the "Add people" list offers and says. Pure, so the sheet stays thin and the rules are tested.
public enum AddPeople {
	/// Everyone in the workspace who is not already here: people and agents together. Never a system
	/// account (the Chief of Staff, flagged `isSystem`) or an integration account (type "system").
	/// A to Z; while searching, the best match first.
	public static func candidates(_ actors: [ChatActor], excluding: Set<String>, query: String) -> [ChatActor] {
		let offered = actors.filter { !excluding.contains($0.id) && !$0.isSystem && !$0.isIntegration }
			.sorted { $0.participant.name.localizedCaseInsensitiveCompare($1.participant.name) == .orderedAscending }
		return ActorSearch.filter(offered, query: query) { $0.participant.name }
	}

	/// The docked button: "Add" with nothing picked, then "Add 1 person" or "Add N people".
	public static func buttonTitle(count: Int) -> String {
		switch count {
		case ...0: L10n.tr("Add")
		case 1: L10n.tr("Add 1 person")
		default: L10n.tr("Add {{count}} people", ["count": String(count)])
		}
	}

	/// The toast after adding: the name for one person, a count for several.
	public static func addedToast(names: [String]) -> String {
		names.count == 1
			? L10n.tr("{{name}} added", ["name": names[0]])
			: L10n.tr("{{count}} people added", ["count": String(names.count)])
	}

	/// The line shown when the list is empty: nothing matches the search, or nobody is left to add.
	public static func emptyText(query: String) -> String {
		let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
		return trimmed.isEmpty
			? L10n.tr("Everyone in this workspace is already here.")
			: L10n.tr("No one matches “{{query}}”. Try a different name.", ["query": trimmed])
	}

	public static var failureText: String { L10n.tr("Couldn’t add people. Your picks are still selected. Try again.") }
}
