import Foundation
import MaskinAPI
import OpenAPIRuntime

/// Reads the agent and the chat a link points at, with the same calls the Agents and Chats screens
/// use. No server change: an agent is one actor read plus its newest session, a chat is one
/// conversation read plus its newest message.
public struct APILinkedPlacesRemote: LinkedPlacesRemote {
	private let client: Client
	private let workspaceID: String
	/// How many of an agent's newest sessions are read to count its queue.
	private static let queueWindow = 50

	public init(client: Client, workspaceID: String) {
		self.client = client
		self.workspaceID = workspaceID
	}

	public func agent(id: String) async throws -> LinkedAgent? {
		let output = try await client.get_sol_api_sol_actors_sol__lcub_id_rcub_(
			.init(path: .init(id: id), headers: .init(x_hyphen_workspace_hyphen_id: workspaceID)))
		let row: Operations.get_sol_api_sol_actors_sol__lcub_id_rcub_.Output.Ok.Body.jsonPayload
		switch output {
		case .ok(let ok): row = try ok.body.json
		case .notFound: return nil
		default: throw AgentsError(L10n.tr("Couldn't open this agent."))
		}
		// A person at an agent address is not an agent: the link stays a link.
		guard row._type == "agent" else { return nil }
		// A failed session read leaves the badge and the waiting line out; it does not fail the card.
		// The newest sessions come back with their status, so the queue is counted from the same read.
		var working: Bool?
		var waiting = 0
		var currentItem: String?
		var lastActive: Date?
		do {
			let recent = try await APIAgentsSource(client: client, workspaceID: workspaceID)
				.sessions(agentID: id, limit: Self.queueWindow)
			let stored = AgentStatus(rawValue: row.agentState.rawValue) ?? .idle
			working = AgentStatusResolver.resolve(stored: stored, latest: recent.first) == .running
			waiting = LinkedAgent.waitingCount(of: recent)
			lastActive = LinkedAgent.newestActivity(in: recent)
			if working == true, let itemID = recent.first(where: \.isWorkingNow)?.initiatedFromObjectID {
				currentItem = await itemTitle(id: itemID)
			}
		} catch {}
		return LinkedAgent(
			target: LinkedTarget(kind: .agent, uuid: row.id), name: row.name,
			summary: LinkedObject.summary(from: row.description), isWorking: working, waiting: waiting,
			currentItem: currentItem, lastActive: lastActive,
			skills: LinkedAgent.sortedSkills((row.skills ?? []).map(\.name)))
	}

	/// The title of an item, for the line "Doing now". Nil when it cannot be read: the line is left out.
	private func itemTitle(id: String) async -> String? {
		guard let output = try? await client.get_sol_api_sol_objects_sol__lcub_id_rcub_(.init(path: .init(id: id))),
			case .ok(let ok) = output, let body = try? ok.body.json
		else { return nil }
		let title = body.title?.trimmingCharacters(in: .whitespacesAndNewlines)
		return (title ?? "").isEmpty ? nil : title
	}

	public func chat(id: String) async throws -> LinkedChat? {
		let output = try await client.get_sol_api_sol_conversations_sol__lcub_id_rcub_(
			.init(path: .init(id: id), headers: .init(x_hyphen_workspace_hyphen_id: workspaceID)))
		let row: Operations.get_sol_api_sol_conversations_sol__lcub_id_rcub_.Output.Ok.Body.jsonPayload
		switch output {
		case .ok(let ok): row = try ok.body.json
		case .notFound: return nil
		case .undocumented(let status, _) where status == 403 || status == 404: return nil
		default: throw ChatsError(L10n.tr("Couldn't open this conversation."))
		}
		// The newest message is a second read; without it the card shows the rest.
		let newest = try? await APIChatsSource(client: client, workspaceID: workspaceID)
			.messages(conversationID: id, beforeID: nil, afterID: nil, limit: 5).messages
			.last { $0.kind == "message" }
		return LinkedChat(
			target: LinkedTarget(kind: .chat, uuid: row.id), title: row.title, isPinned: row.pinned,
			isArchived: row.archived, lastAuthorID: newest?.actorID, lastAuthorName: newest?.actorName,
			lastAuthorIsAgent: newest?.author == .agent, lastText: LinkedChat.line(from: newest?.content),
			people: row.participants.map(\.actorName),
			updatedAt: ChatDates.parse(row.lastMessageAt) ?? ChatDates.parse(row.createdAt))
	}
}
