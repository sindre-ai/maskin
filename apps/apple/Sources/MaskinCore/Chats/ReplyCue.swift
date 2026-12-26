import Foundation

/// The one quiet line under the message box that says who will answer (Chat redesign 26). The words
/// are formatting only: who is woken follows the server's wake rule (`decideWakes` in
/// `packages/shared`, the same rule web's composer cue reads), so the line cannot promise an answer
/// the server will not send.
public enum ReplyCue {
	public static var nobody: String { L10n.tr("No agent will reply. Tag one with @.") }
	public static var onlyPeopleTagged: String { L10n.tr("Only people are tagged, so no agent will reply.") }

	/// A chat with this many active people or more is a group chat, where the wake rule applies.
	/// Below it the agent in the chat answers.
	static let groupMinimum = 3

	/// The writer of the latest real message that is not yours, if any.
	public struct Speaker: Equatable, Sendable {
		public var id: String
		public var kind: ChatParticipant.Kind
		public init(id: String, kind: ChatParticipant.Kind) {
			self.id = id
			self.kind = kind
		}
	}

	/// The line for the box right now, or nil when it cannot be told yet (the people or the history
	/// are still loading) so nothing wrong is shown.
	/// - Parameters:
	///   - selfID: the person writing.
	///   - participants: who is in the chat, you included.
	///   - tagged: who the box tags with @, in pick order.
	///   - lastOther: the latest real message not written by you; nil when there is none.
	///   - isFirstMessage: the chat has no earlier real message.
	///   - historyComplete: false while older pages exist that are not loaded, when `lastOther`
	///     could be wrong.
	public static func line(
		selfID: String, participants: [ChatParticipant], tagged: [ChatMention], lastOther: Speaker?,
		isFirstMessage: Bool, historyComplete: Bool
	) -> String? {
		// The chat's people have not arrived yet: "No agent will reply" would be a false warning.
		guard !participants.isEmpty else { return nil }

		// Tagged agents who are not in the chat yet are added by the server before it decides.
		var everyone = participants
		for mention in tagged where mention.id != selfID && !everyone.contains(where: { $0.id == mention.id }) {
			everyone.append(ChatParticipant(id: mention.id, name: mention.name, kind: mention.kind))
		}
		let agents = uniqueAgents(everyone.filter { $0.kind == .agent && $0.id != selfID })
		let taggedIDs = tagged.map(\.id).filter { $0 != selfID }

		// Tagged agents, exactly those; people tagged next to them are ignored.
		let taggedAgents = agents.filter { taggedIDs.contains($0.id) }
		if !taggedAgents.isEmpty { return sentence(taggedAgents) }
		if !taggedIDs.isEmpty { return onlyPeopleTagged }

		// Not a group chat: the agent in it answers.
		if participants.count < groupMinimum {
			return agents.isEmpty ? nobody : sentence(agents)
		}

		if isFirstMessage {
			return agents.count == 1 ? sentence(agents) : nobody
		}
		// A reply goes to the last other writer when that is an agent still in the chat.
		guard historyComplete else { return nil }
		if let last = lastOther, last.kind == .agent, let agent = agents.first(where: { $0.id == last.id }) {
			return sentence([agent])
		}
		return nobody
	}

	private static func uniqueAgents(_ agents: [ChatParticipant]) -> [ChatParticipant] {
		var seen = Set<String>()
		return agents.filter { seen.insert($0.id).inserted }
	}

	private static func sentence(_ agents: [ChatParticipant]) -> String {
		switch agents.count {
		case 1: return L10n.tr("{{name}} will reply", ["name": agents[0].name])
		case 2: return L10n.tr("{{first}} and {{second}} will reply", ["first": agents[0].name, "second": agents[1].name])
		default: return L10n.tr("{{count}} agents will reply", ["count": String(agents.count)])
		}
	}
}
