import MaskinCore
import MaskinUI
import SwiftUI

extension InternalLinkDirectory {
	/// What an in-app link should look like: an icon and kind now, the thing's own name once the
	/// directory has fetched it. A GitHub pull request or issue is the chip its address gives
	/// ("repo #n", marked as leaving the app), plus the state once the server has answered (the chip
	/// keeps its words and width). Nil for anything else.
	func info(for url: URL) -> MarkdownLinkInfo? {
		if let github = GitHubLink(url: url) {
			var info = Self.plainInfo(for: github)
			info.status = githubPreview(github)?.statusKey
			return info
		}
		guard let link = DeepLink(url: url) else { return nil }
		switch link {
		case .object(let workspace, let id):
			switch lookup(id, workspace: workspace) {
			case .object(let found):
				return MarkdownLinkInfo(
					symbol: MaskinObjectType.symbol(for: found.type) ?? "doc.text", kindLabel: Self.label(forType: found.type),
					title: found.title, objectType: found.type, status: found.status)
			case .loading:
				return MarkdownLinkInfo(symbol: "doc.text", kindLabel: L10n.tr("Item"), phase: .loading)
			case .deleted:
				return MarkdownLinkInfo(symbol: "trash", kindLabel: L10n.tr("Item"), phase: .deleted)
			case .unreadable:
				return MarkdownLinkInfo(symbol: "doc.text", kindLabel: L10n.tr("Item"))
			}
		case .chat, .thread:
			return MarkdownLinkInfo(symbol: "bubble.left", kindLabel: L10n.tr("Chat"))
		case .file:
			return MarkdownLinkInfo(symbol: "doc", kindLabel: L10n.tr("File"))
		case .notifications:
			return MarkdownLinkInfo(symbol: "sparkles", kindLabel: L10n.tr("For you"))
		case .agents:
			return MarkdownLinkInfo(symbol: "person.2", kindLabel: L10n.tr("Agents"))
		case .agent:
			return MarkdownLinkInfo(symbol: "person", kindLabel: L10n.tr("Agent"))
		case .loop(_, let id):
			return namedInfo(.loop, id: id, symbol: LinkedKindSymbol.loop, kindLabel: L10n.tr("Flow"),
				deletedLabel: L10n.tr("Deleted flow"))
		case .trigger(_, let id):
			// A trigger that is not in the loaded list stays the kind word alone.
			return namedInfo(.trigger, id: id, symbol: "bolt", kindLabel: L10n.tr("Trigger"),
				deletedLabel: L10n.tr("Deleted trigger"))
		case .session:
			return MarkdownLinkInfo(symbol: "terminal", kindLabel: L10n.tr("Session"))
		case .why:
			return MarkdownLinkInfo(symbol: "questionmark.circle", kindLabel: L10n.tr("Why"))
		case .settings:
			return MarkdownLinkInfo(symbol: "gearshape", kindLabel: L10n.tr("Settings"))
		case .list(_, let kind):
			switch kind {
			case .triggers: return MarkdownLinkInfo(symbol: "bolt", kindLabel: L10n.tr("Triggers"))
			case .loops: return MarkdownLinkInfo(symbol: LinkedKindSymbol.loop, kindLabel: L10n.tr("Flows"))
			case .chats: return MarkdownLinkInfo(symbol: "bubble.left", kindLabel: L10n.tr("Chats"))
			}
		}
	}

	/// The chip a GitHub link draws from its address alone, with no lookup: what a link past the lookup cap, or one
	/// the server cannot read, shows.
	static func plainInfo(for github: GitHubLink) -> MarkdownLinkInfo {
		MarkdownLinkInfo(symbol: github.symbol, kindLabel: github.kindLabel, title: github.title, leavesApp: true)
	}

	/// A loop's or trigger's chip: its name, "Deleted loop" if it is gone, else the kind word.
	private func namedInfo(
		_ kind: LinkedTarget.Kind, id: String, symbol: String, kindLabel: String, deletedLabel: String
	) -> MarkdownLinkInfo {
		var title: String?
		if let found = named(kind, id: id) {
			title = found.isDeleted ? deletedLabel : found.title
		}
		return MarkdownLinkInfo(symbol: symbol, kindLabel: kindLabel, title: title)
	}

	/// "bet" → "Bet", "customer_note" → "Customer note".
	static func label(forType type: String) -> String {
		let words = type.replacingOccurrences(of: "_", with: " ").trimmingCharacters(in: .whitespaces)
		let label: String = words.isEmpty ? "Item" : words.prefix(1).uppercased() + words.dropFirst()
		return L10n.tr(label)
	}
}
