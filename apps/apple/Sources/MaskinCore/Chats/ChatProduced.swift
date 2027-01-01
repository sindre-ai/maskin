import Foundation

/// One row of the workspace's event history, read for what the Overview's Items tab needs
/// (`GET /api/events/history`).
public struct ChatSessionEvent: Equatable, Sendable {
	public var actorID: String
	public var action: String
	public var entityType: String
	public var entityID: String
	public var createdAt: Date?
	/// What the event says the object is called (`data.title`), when it says.
	public var title: String?
	/// A file's name, type and size (`data.name`, `data.mimeType`, `data.sizeBytes`).
	public var name: String?
	public var mimeType: String?
	public var sizeBytes: Int?

	public init(
		actorID: String, action: String, entityType: String, entityID: String, createdAt: Date?,
		title: String? = nil, name: String? = nil, mimeType: String? = nil, sizeBytes: Int? = nil
	) {
		self.actorID = actorID
		self.action = action
		self.entityType = entityType
		self.entityID = entityID
		self.createdAt = createdAt
		self.title = title
		self.name = name
		self.mimeType = mimeType
		self.sizeBytes = sizeBytes
	}
}

/// An object or a file the chat's sessions made or changed.
public struct ChatProducedItem: Equatable, Identifiable, Sendable {
	public var target: LinkedTarget
	/// "bet", "task", "insight" or "file".
	public var entityType: String
	public var title: String?
	public var mimeType: String?
	public var sizeBytes: Int?

	public var id: String { target.key }
	public var isFile: Bool { target.kind == .file }

	public init(
		target: LinkedTarget, entityType: String, title: String?, mimeType: String? = nil, sizeBytes: Int? = nil
	) {
		self.target = target
		self.entityType = entityType
		self.title = title
		self.mimeType = mimeType
		self.sizeBytes = sizeBytes
	}

	/// The title and the small line under it for the row. What the lookup found wins over what the
	/// event said (an event often carries no title); a draft says "Draft".
	public func display(resolved: LinkedItem?) -> (title: String, kindLabel: String) {
		// English keeps the type as the server names it; Danish says it in words.
		let typeWord = UILanguageState.current == .en ? entityType : L10n.tr(entityType.capitalized)
		let fallbackTitle =
			Self.clean(title) ?? (isFile ? L10n.tr("Untitled file") : L10n.tr("Untitled {{type}}", ["type": typeWord]))
		let fallbackLabel = isFile ? (Self.clean(mimeType) ?? L10n.tr("File")) : L10n.tr(entityType.capitalized)
		switch resolved {
		case .object(let object)?:
			return (Self.clean(object.title) ?? fallbackTitle, object.kindLabel)
		case .draft(let object, _)?:
			return (Self.clean(object.title) ?? fallbackTitle, L10n.tr("Draft"))
		case .file(let file)?:
			return (Self.clean(file.name) ?? fallbackTitle, Self.clean(file.mimeType) ?? fallbackLabel)
		case .plain(let reference)?:
			return (Self.clean(reference.title) ?? fallbackTitle, reference.kindLabel)
		case .deleted?:
			return (fallbackTitle, L10n.tr("Deleted"))
		default:
			return (fallbackTitle, fallbackLabel)
		}
	}

	private static func clean(_ text: String?) -> String? {
		let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		return trimmed.isEmpty ? nil : trimmed
	}
}

/// What the chat's sessions produced, worked out the way the web's Items tab does: the events
/// recorded while one of the chat's sessions ran, by an agent that ran one of them.
public enum ChatProduced {
	/// Most events read for one chat.
	public static let maxEvents = 500

	static let objectTypes: Set<String> = ["bet", "task", "insight"]
	static let objectActions: Set<String> = ["created", "updated", "status_changed"]
	static let fileActions: Set<String> = ["created", "updated"]

	/// The span of time to read events for: from the first session's start to the last one's end,
	/// open at the end while any session has not finished. Nil when no session has started.
	public struct Window: Equatable, Sendable {
		public var after: Date
		public var before: Date?
	}

	public static func window(of sessions: [ChatAgentSession]) -> Window? {
		var earliest: Date?
		var latestEnd: Date?
		var anyOpen = false
		for session in sessions {
			guard let start = session.startedAt else { continue }
			if earliest == nil || start < earliest! { earliest = start }
			if let end = session.completedAt {
				if latestEnd == nil || end > latestEnd! { latestEnd = end }
			} else {
				anyOpen = true
			}
		}
		guard let earliest else { return nil }
		return Window(after: earliest, before: anyOpen ? nil : latestEnd)
	}

	/// Objects and files the events say a session's agent made or changed during a session, each once,
	/// in the order the events came.
	public static func items(in events: [ChatSessionEvent], sessions: [ChatAgentSession]) -> [ChatProducedItem] {
		let actors = Set(sessions.map(\.actorID))
		let spans = sessions.compactMap { session -> (start: Date, end: Date?)? in
			session.startedAt.map { ($0, session.completedAt) }
		}
		func inWindow(_ date: Date?) -> Bool {
			guard let date else { return false }
			return spans.contains { date >= $0.start && ($0.end == nil || date <= $0.end!) }
		}
		var seen = Set<String>()
		var result: [ChatProducedItem] = []
		for event in events where actors.contains(event.actorID) && inWindow(event.createdAt) {
			let item: ChatProducedItem
			if objectTypes.contains(event.entityType), objectActions.contains(event.action) {
				item = ChatProducedItem(
					target: LinkedTarget(kind: .object, uuid: event.entityID), entityType: event.entityType,
					title: event.title)
			} else if event.entityType == "file", fileActions.contains(event.action) {
				item = ChatProducedItem(
					target: LinkedTarget(kind: .file, uuid: event.entityID), entityType: "file", title: event.name,
					mimeType: event.mimeType, sizeBytes: event.sizeBytes)
			} else {
				continue
			}
			if seen.insert(item.id).inserted { result.append(item) }
		}
		return result
	}

	/// The produced items no message links to: one that is both shows once, as its linked card.
	public static func unlinked(_ items: [ChatProducedItem], linkedKeys: Set<String>) -> [ChatProducedItem] {
		items.filter { !linkedKeys.contains($0.id) }
	}
}
