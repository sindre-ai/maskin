import Foundation

/// What the card for a linked agent shows. Never the agent's instructions, tools or keys.
public struct LinkedAgent: Equatable, Sendable {
	public var target: LinkedTarget
	public var name: String
	/// The first lines of the description as plain words. Nil when the agent has none.
	public var summary: String?
	/// True while a session is running. Nil when the sessions could not be read: the badge and the
	/// waiting line are then left out, never guessed.
	public var isWorking: Bool?
	/// How many of its sessions wait for a slot (queued, pending or starting).
	public var waiting: Int
	/// The title of the item its running session was started for. Nil when it is not working, when
	/// the run was not started for an item (a chat, a schedule) or when the item could not be read.
	/// Only the fuller card shows it.
	public var currentItem: String?
	/// When its newest session last moved, from its newest sessions. Nil when it has none in them.
	public var lastActive: Date?
	/// Its skill names, A to Z. Empty when it has none.
	public var skills: [String]

	public init(
		target: LinkedTarget, name: String, summary: String? = nil, isWorking: Bool? = nil, waiting: Int = 0,
		currentItem: String? = nil, lastActive: Date? = nil, skills: [String] = []
	) {
		self.target = target
		self.name = name
		self.summary = summary
		self.isWorking = isWorking
		self.waiting = waiting
		self.currentItem = currentItem
		self.lastActive = lastActive
		self.skills = skills
	}

	/// How many of these sessions wait for a slot (queued, pending or starting).
	public static func waitingCount(of sessions: [AgentSession]) -> Int {
		sessions.filter(\.isQueued).count
	}

	/// When the newest of these sessions last moved: its end, else its last step, start or creation.
	public static func newestActivity(in sessions: [AgentSession]) -> Date? {
		sessions.compactMap { $0.completedAt ?? $0.lastStepAt ?? $0.startedAt ?? $0.createdAt }.max()
	}

	/// Skill names A to Z, ignoring case, as every list in the app reads.
	public static func sortedSkills(_ names: [String]) -> [String] {
		names.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
	}

	/// The agent's name, or "Untitled agent" when it has none.
	public var displayName: String {
		let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
		return trimmed.isEmpty ? L10n.tr("Untitled agent") : trimmed
	}
}

/// What the card for a linked chat shows. Never an unread count.
public struct LinkedChat: Equatable, Sendable {
	public var target: LinkedTarget
	public var title: String
	public var isPinned: Bool
	public var isArchived: Bool
	/// Who wrote the newest message and its words as one plain line. Nil for a chat with no messages.
	public var lastAuthorID: String?
	public var lastAuthorName: String?
	public var lastAuthorIsAgent = false
	public var lastText: String?
	/// Everyone in the chat, by name.
	public var people: [String]
	public var updatedAt: Date?

	public init(
		target: LinkedTarget, title: String, isPinned: Bool = false, isArchived: Bool = false,
		lastAuthorID: String? = nil, lastAuthorName: String? = nil, lastAuthorIsAgent: Bool = false,
		lastText: String? = nil, people: [String] = [], updatedAt: Date? = nil
	) {
		self.target = target
		self.title = title
		self.isPinned = isPinned
		self.isArchived = isArchived
		self.lastAuthorID = lastAuthorID
		self.lastAuthorName = lastAuthorName
		self.lastAuthorIsAgent = lastAuthorIsAgent
		self.lastText = lastText
		self.people = people
		self.updatedAt = updatedAt
	}

	public var displayTitle: String {
		let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
		return trimmed.isEmpty ? L10n.tr("Untitled chat") : trimmed
	}

	/// "Author: words" for the newest message, or nil when there is none.
	public var summary: String? {
		guard let lastText else { return nil }
		guard let author = lastAuthorName, !author.isEmpty else { return lastText }
		return "\(author): \(lastText)"
	}

	/// "Pinned" or "Archived" (pinned wins), or nil.
	public var badge: String? { isPinned ? L10n.tr("Pinned") : (isArchived ? L10n.tr("Archived") : nil) }

	/// The names the People fact shows: the first three, then how many more.
	public var peopleLine: String? {
		guard !people.isEmpty else { return nil }
		let shown = people.prefix(3).joined(separator: ", ")
		return people.count > 3 ? "\(shown) +\(people.count - 3)" : shown
	}

	/// The newest message's words as one plain line, from markdown.
	public static func line(from content: String?) -> String? {
		LinkedObject.summary(from: content)
	}
}

/// The two reads an agent card and a chat card make, kept apart so the store tests against a fake.
public protocol LinkedPlacesRemote: Sendable {
	/// The agent behind an id. Nil when the address is a person, not an agent.
	func agent(id: String) async throws -> LinkedAgent?
	/// The chat behind an id. Nil when it cannot be shown to you: you are not in it, or it is gone.
	/// The two are one answer on purpose, so the card says nothing about whether a chat exists.
	func chat(id: String) async throws -> LinkedChat?
}
