import Foundation

/// The three tabs of a chat's Overview sheet, in the web's order and with its words.
public enum OverviewTab: String, CaseIterable, Identifiable, Sendable {
	case items, background, computers

	public var id: String { rawValue }

	public var title: String {
		switch self {
		case .items: L10n.tr("Items")
		case .background: L10n.tr("Background")
		case .computers: L10n.tr("Computers")
		}
	}
}

/// Where a background session stands for the person, as the web's Background list groups them:
/// the ones asking you something first, then the ones that stopped, then working, then done.
public enum BackgroundGroup: Int, CaseIterable, Identifiable, Sendable {
	case waiting, failed, working, done

	public var id: Int { rawValue }

	public var title: String {
		switch self {
		case .waiting: L10n.tr("Waiting on you")
		case .failed: L10n.tr("Needs attention")
		case .working: L10n.tr("Working")
		case .done: L10n.tr("Done")
		}
	}
}

/// The Background tab: every session this chat handed work to, grouped by where it stands.
public enum ChatBackground {
	public struct Section: Identifiable, Equatable, Sendable {
		public var group: BackgroundGroup
		public var sessions: [SpawnedSession]
		public var id: Int { group.id }
	}

	/// Sessions in the order of the groups, newest first within one. A session whose status the
	/// app has no pill for is left out, as the handoff card leaves it out. A session is waiting on
	/// you while it is queued or working and a question it asked is still open.
	public static func sections(messages: [ChatMessage], answeredQuestionIDs: Set<Int>) -> [Section] {
		var latest: [String: SpawnedSession] = [:]
		for message in messages {
			for session in message.spawnedSessions { latest[session.id] = session }
		}
		let asking = Set(
			messages.compactMap { message -> String? in
				guard message.isHelperQuestion, let id = message.serverID, !answeredQuestionIDs.contains(id)
				else { return nil }
				return message.questionSessionID
			})
		var buckets: [BackgroundGroup: [SpawnedSession]] = [:]
		for session in latest.values {
			guard let pill = session.pill else { continue }
			let group: BackgroundGroup
			switch pill {
			case .queued, .working: group = asking.contains(session.id) ? .waiting : .working
			case .waiting: group = .waiting
			case .failed: group = .failed
			case .done: group = .done
			}
			buckets[group, default: []].append(session)
		}
		return BackgroundGroup.allCases.compactMap { group in
			guard let sessions = buckets[group], !sessions.isEmpty else { return nil }
			let ordered = sessions.sorted {
				($0.startedAt ?? .distantPast) > ($1.startedAt ?? .distantPast)
			}
			return Section(group: group, sessions: ordered)
		}
	}

	/// The one line under the tab's title, worded as the web's.
	public static func summary(_ sections: [Section]) -> String {
		func count(_ group: BackgroundGroup) -> Int {
			sections.first { $0.group == group }?.sessions.count ?? 0
		}
		if sections.isEmpty { return L10n.tr("Nothing has been handed off yet.") }
		let waiting = count(.waiting)
		if waiting > 0 {
			return waiting == 1
				? L10n.tr("{{count}} background session is waiting on you.", ["count": String(waiting)])
				: L10n.tr("{{count}} background sessions are waiting on you.", ["count": String(waiting)])
		}
		let failed = count(.failed)
		if failed > 0 {
			return failed == 1
				? L10n.tr("{{count}} background session needs your attention.", ["count": String(failed)])
				: L10n.tr("{{count}} background sessions need your attention.", ["count": String(failed)])
		}
		let working = count(.working)
		if working > 0 {
			return working == 1
				? L10n.tr("{{count}} background session is working.", ["count": String(working)])
				: L10n.tr("{{count}} background sessions are working.", ["count": String(working)])
		}
		return L10n.tr("All background sessions are done.")
	}

	/// How many sessions are open: the number on the tab.
	public static func count(_ sections: [Section]) -> Int { sections.reduce(0) { $0 + $1.sessions.count } }
}

/// The Computers tab: what each agent in the chat waits for you to do on its computer.
public enum ChatComputers {
	/// The message of an agent's latest computer request, unless a person has written since. Writing
	/// in the chat is how a request is answered, so a human message clears every open one (as the
	/// web does). `messages` are oldest first.
	public static func pendingRequests(messages: [ChatMessage]) -> [String: ChatMessage] {
		var pending: [String: ChatMessage] = [:]
		for message in messages {
			if message.author == .agent, ComputerRequest(message: message) != nil {
				pending[message.actorID] = message
			} else if message.author == .human {
				pending.removeAll()
			}
		}
		return pending
	}
}
