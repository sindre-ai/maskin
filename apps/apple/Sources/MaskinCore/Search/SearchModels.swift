import Foundation

/// What a search result points at. The shell maps each kind onto its own navigation. Flows are
/// loop objects, so they stay `.object` here and open like any object; `SearchGroup` separates them.
public enum SearchKind: String, Sendable, Equatable, Hashable, CaseIterable {
	case object, chat, agent, file, person, automation
}

/// The sections of the results list, in display order.
public enum SearchGroup: String, Sendable, Equatable, Hashable, CaseIterable {
	case team, flows, agents, people, objects, automations, files

	public var title: String {
		switch self {
		case .team: L10n.tr("Chats")
		case .flows: L10n.tr("Flows")
		case .agents: L10n.tr("Agents")
		case .people: L10n.tr("People")
		case .objects: L10n.tr("Items")
		case .automations: L10n.tr("Automations")
		case .files: L10n.tr("Files")
		}
	}

	/// The group's name in the web's `search_result_opened` (`result_group`).
	public var analyticsKey: String {
		switch self {
		case .team: "chats"
		case .flows: "loops"
		case .agents: "agents"
		case .people: "people"
		case .objects: "objects"
		case .automations: "automations"
		case .files: "files"
		}
	}

	/// The word after "Show only", lower case; nil for Items, which has no Show only.
	public var showOnlyWord: String? {
		switch self {
		case .objects: nil
		default: title.lowercased()
		}
	}

	/// The same order as the web page: Chats, Flows, Agents, People, Items, Automations, Files.
	static let displayOrder: [SearchGroup] = [.team, .flows, .agents, .people, .objects, .automations, .files]
}

/// The kinds of file the search tells apart (the server's row types `file_image`, `file_html`,
/// `file_document`, `file_other`). A kind has its own pill in the @ menu (@image, @html, @pdf); the
/// Files chip counts them all.
public enum SearchFileKind: String, Sendable, Equatable, Hashable, CaseIterable {
	case image, html, document, other

	/// The row type the server sends for this kind.
	public var rowType: String { "file_\(rawValue)" }

	public init?(rowType: String?) {
		guard let rowType, rowType.hasPrefix("file_") else { return nil }
		self.init(rawValue: String(rowType.dropFirst("file_".count)))
	}

	/// The pill and chip word, as on the web ("Type: Pages").
	public var title: String {
		switch self {
		case .image: L10n.tr("Images")
		case .html: L10n.tr("Pages")
		case .document: L10n.tr("Documents")
		case .other: L10n.tr("Other files")
		}
	}
}

/// The scope chips: everything, or one group. Items narrow further by type through
/// `SearchScope.objectTypes(in:)` (the sub-chips).
public enum SearchScope: String, Sendable, Equatable, Hashable, CaseIterable, Identifiable {
	case all, team, objects, flows, agents, people, automations, files

	public var id: String { rawValue }

	/// The chips the search tab offers, in order.
	public static let chips: [SearchScope] = [.all, .team, .flows, .agents, .people, .objects, .automations, .files]

	public var title: String {
		switch self {
		case .all: L10n.tr("All")
		case .team: L10n.tr("Chats")
		case .objects: L10n.tr("Items")
		case .flows: L10n.tr("Flows")
		case .agents: L10n.tr("Agents")
		case .people: L10n.tr("People")
		case .automations: L10n.tr("Automations")
		case .files: L10n.tr("Files")
		}
	}

	/// The group a scope narrows to; nil for All.
	public var group: SearchGroup? {
		switch self {
		case .all: nil
		case .team: .team
		case .objects: .objects
		case .flows: .flows
		case .agents: .agents
		case .people: .people
		case .automations: .automations
		case .files: .files
		}
	}

	/// Whether a result belongs in this scope. `objectType` narrows `.objects` to one type, `fileKind`
	/// narrows `.files` to one kind of file.
	func includes(_ result: SearchResult, objectType: String? = nil, fileKind: SearchFileKind? = nil) -> Bool {
		switch self {
		case .all: true
		case .team: result.group == .team
		case .agents: result.group == .agents
		case .flows: result.group == .flows
		case .people: result.group == .people
		case .automations: result.group == .automations
		case .files:
			result.group == .files && (fileKind == nil || result.fileKind == fileKind)
		case .objects:
			result.group == .objects && (objectType == nil || result.detail == objectType)
		}
	}

	/// The object types present in `results` (flows excluded), most frequent first, then by name.
	/// These are the sub-chips under Objects.
	public static func objectTypes(in results: [SearchResult]) -> [String] {
		var counts: [String: Int] = [:]
		for result in results where result.group == .objects {
			if let type = result.detail, !type.isEmpty { counts[type, default: 0] += 1 }
		}
		return counts.keys.sorted { (counts[$0]!, $1) > (counts[$1]!, $0) }
	}
}

/// One search hit. `id` is the entity id (object / conversation / agent / file); `title` is always
/// a resolved name, never an id.
public struct SearchResult: Identifiable, Sendable, Equatable, Hashable {
	public var kind: SearchKind
	public var entityId: String
	public var title: String
	/// Muted suffix on the title line: status for objects, participants for chats, kind and size for
	/// files ("HTML page, 48 KB").
	public var subtitle: String
	public var snippet: String
	/// Object type (`task`, `bet`...) for objects; the row type (`file_html`...) for files.
	public var detail: String?
	public var updatedAt: Date?

	public var id: String { "\(kind.rawValue):\(entityId)" }

	/// The kind of file; nil for anything that is not a file.
	public var fileKind: SearchFileKind? { kind == .file ? SearchFileKind(rowType: detail) : nil }

	/// Flows are loop objects.
	public var isFlow: Bool { kind == .object && detail == "loop" }

	/// The section this result is listed under.
	public var group: SearchGroup {
		switch kind {
		case .chat: .team
		case .agent: .agents
		case .file: .files
		case .person: .people
		case .automation: .automations
		case .object: isFlow ? .flows : .objects
		}
	}

	public init(
		kind: SearchKind, entityId: String, title: String, subtitle: String = "",
		snippet: String = "", detail: String? = nil, updatedAt: Date? = nil
	) {
		self.kind = kind
		self.entityId = entityId
		self.title = title
		self.subtitle = subtitle
		self.snippet = snippet
		self.detail = detail
		self.updatedAt = updatedAt
	}
}

public struct SearchSection: Identifiable, Sendable, Equatable {
	public var group: SearchGroup
	public var results: [SearchResult]
	public var id: String { group.rawValue }
}

public struct SearchError: Error, Equatable, Sendable {
	public var message: String
	public var isOffline: Bool

	public init(_ message: String, isOffline: Bool = false) {
		self.message = message
		self.isOffline = isOffline
	}
}

/// What the server search answered: its rows in its own order, and whether some of its sources failed.
public struct SearchAnswer: Sendable, Equatable {
	public var results: [SearchResult]
	/// Some sources failed while the others answered, so counts may be understated.
	public var isPartial: Bool
	/// How many rows each status holds for these words, from the server; nil when it sent none.
	public var statusCounts: [SearchStatus: Int]?

	public init(results: [SearchResult], isPartial: Bool = false, statusCounts: [SearchStatus: Int]? = nil) {
		self.results = results
		self.isPartial = isPartial
		self.statusCounts = statusCounts
	}
}

/// Everything Search needs from the server. The production implementation is `APISearchRemote`;
/// tests supply a fake.
public protocol SearchRemote: Sendable {
	/// `GET /api/search`: chats, flows, agents, people, items, automations and files, matched and
	/// ordered by the server, the same answer in the same order as the web. `participants` (actor ids) keeps only the chats all of
	/// them are in; the other sources then answer nothing.
	func search(query: String, participants: [String], limit: Int) async throws -> SearchAnswer
	/// The same with the Filters sheet's choices (status, updated, sort) sent along.
	func search(query: String, participants: [String], filters: SearchFilters, limit: Int) async throws -> SearchAnswer
	/// Every person and agent in the workspace, for the @ menu.
	func people() async throws -> [SearchPerson]
}

extension SearchRemote {
	public func people() async throws -> [SearchPerson] { [] }
	/// A remote that knows no filters answers as if none were set.
	public func search(query: String, participants: [String], filters: SearchFilters, limit: Int) async throws -> SearchAnswer {
		try await search(query: query, participants: participants, limit: limit)
	}
}
