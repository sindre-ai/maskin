import Foundation
import MaskinAPI

// The cards an agent puts in chat besides the Keychain ones. The web draws all of them from
// message metadata; native reads the same keys.

/// An agent's ask to connect a provider (`metadata.integration_connect`, from `connect_integration`).
public struct IntegrationConnectRequest: Equatable, Sendable {
	/// The provider slug the agent asked for, e.g. `linear`.
	public var provider: String

	public init(provider: String) { self.provider = provider }

	public init?(message: ChatMessage) {
		guard let provider = message.metadata?["integration_connect"]?["provider"]?.stringValue, !provider.isEmpty
		else { return nil }
		self.provider = provider
	}
}

/// An agent asking the person to act on its own computer (`metadata.computer_request`, from
/// `show_computer`): a 2FA prompt, a CAPTCHA, a confirmation.
public struct ComputerRequest: Equatable, Sendable {
	public var sessionID: String
	public var task: String
	/// A helper another agent started: Done goes to its own session, not the chat.
	public var replyToSession: Bool

	/// What a Done press tells the agent. Sent hidden, so the chat does not show it.
	public static let doneMessage = "Done: I've finished on the computer. Please take a screenshot and carry on."

	public init?(message: ChatMessage) {
		guard let raw = message.metadata?["computer_request"], let sessionID = raw["session_id"]?.stringValue,
			let task = raw["task"]?.stringValue
		else { return nil }
		self.sessionID = sessionID
		self.task = task
		self.replyToSession = raw["reply_to_session"]?.boolValue == true
	}
}

/// An agent's ask for access to an integration that is connected but not allowed for it
/// (`metadata.integration_access_request`, from `request_integration_access`).
public struct IntegrationAccessRequest: Equatable, Sendable {
	public enum Level: String, Sendable {
		case read, draft, readWrite = "read_write"

		/// "none" < "read" < "draft" < "read_write", for comparing what an agent has with what it asked for.
		var rank: Int {
			switch self {
			case .read: 1
			case .draft: 2
			case .readWrite: 3
			}
		}
		public var words: String {
			switch self {
			case .read: "read access"
			case .draft: "draft access"
			case .readWrite: "full access"
			}
		}
		/// The short name the access picker shows (the server's `AGENT_ACCESS_LABELS`).
		public var label: String { access.label }
		/// The same level as the Settings screens name it.
		public var access: AgentAccess {
			switch self {
			case .read: .read
			case .draft: .draft
			case .readWrite: .readWrite
			}
		}
	}

	/// One action group the agent asked for (LinkedIn posts) and the level it needs there.
	public struct AskedGroup: Equatable, Sendable, Identifiable {
		public var key: String
		public var label: String
		public var level: Level
		public var id: String { key }
	}

	public var sessionID: String
	public var integrationID: String
	public var displayName: String
	/// The provider's id ("gmail"), which decides whether Draft is offered on the card.
	public var provider: String?
	public var level: Level
	/// The action groups the agent asked for. `level` is then the lowest level for the rest.
	public var groups: [AskedGroup] = []
	public var reason: String?
	/// A helper another agent started: answered through its own session, not the chat.
	public var replyToSession: Bool
	/// Set by the server, never the agent, when the card can also allow write in this chat for a few
	/// hours. The text is fixed per provider; the tool is the one the refused call used.
	public var chatLift: ChatLift?

	/// What "Allow in this chat" offers: a limited time, in this chat only.
	public struct ChatLift: Equatable, Sendable {
		public var hours: Int
		public var text: String
		public var tool: String?
	}

	/// The chat offer, only for a write ask: only the full level can be lifted.
	public var lift: ChatLift? { level == .readWrite && groups.isEmpty ? chatLift : nil }

	public init?(message: ChatMessage) {
		guard let raw = message.metadata?["integration_access_request"],
			let sessionID = raw["session_id"]?.stringValue,
			let integrationID = raw["integration_id"]?.stringValue,
			let name = raw["display_name"]?.stringValue, !name.isEmpty,
			// `asked_level` is the real ask: `level` shows Read for a Draft ask, to builds that cannot read it.
			let level = (raw["asked_level"]?.stringValue ?? raw["level"]?.stringValue).flatMap(Level.init(rawValue:))
		else { return nil }
		self.sessionID = sessionID
		self.integrationID = integrationID
		self.displayName = name
		self.provider = raw["provider"]?.stringValue
		self.level = level
		self.groups = (raw["groups"]?.arrayValue ?? []).compactMap { item in
			guard let key = item["key"]?.stringValue, let label = item["label"]?.stringValue,
				let asked = item["level"]?.stringValue.flatMap(Level.init(rawValue:))
			else { return nil }
			return AskedGroup(key: key, label: label, level: asked)
		}
		self.reason = raw["reason"]?.stringValue
		self.replyToSession = raw["reply_to_session"]?.boolValue == true
		if let lift = raw["chat_lift"], let hours = lift["hours"]?.intValue, hours > 0,
			let text = lift["text"]?.stringValue, !text.isEmpty
		{
			self.chatLift = ChatLift(hours: hours, text: text, tool: lift["tool"]?.stringValue)
		}
	}

	/// A normal chat message that asks the agent to put the request again after a decline.
	public var askAgainText: String { "Please ask me again about \(displayName). I've changed my mind." }

	/// The levels the person may grant: what was asked for or less (the card lets them lower it
	/// before Allow, never raise it).
	public var choosableLevels: [Level] {
		let offered: [Level] = AgentAccess.offersDraft(provider: provider) ? [.read, .draft, .readWrite] : [.read, .readWrite]
		return offered.filter { $0.rank <= level.rank }
	}

	/// The same ask at another level, for the Allow press.
	public func with(level: Level) -> IntegrationAccessRequest {
		var copy = self
		copy.level = level
		return copy
	}

	/// The one line a card shows once allowed: "Allowed Gmail for Chief of Staff." Without the agent's
	/// name (a card whose author is unknown) it says "this agent".
	public func allowedLine(agentName: String?) -> String {
		L10n.tr("Allowed {{name}} for {{agent}}.", ["name": displayName, "agent": Self.who(agentName)])
	}

	/// The line once allowed in this chat only: "Allowed Calendar for Chief of Staff in this chat for 8 hours."
	public func chatAllowedLine(agentName: String?) -> String {
		L10n.tr(
			"Allowed {{name}} for {{agent}} in this chat for {{hours}} hours.",
			["name": displayName, "agent": Self.who(agentName), "hours": String(chatLift?.hours ?? 0)])
	}

	public func declinedLine(agentName: String?) -> String {
		L10n.tr("Declined {{name}} for {{agent}}.", ["name": displayName, "agent": Self.who(agentName)])
	}

	static func who(_ agentName: String?) -> String {
		let trimmed = agentName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		return trimmed.isEmpty ? L10n.tr("this agent") : trimmed
	}

	/// What the person says back after an Allow, worded as the web does. `changed` is false when the
	/// agent already had it. In a chat the agent is also asked for one short line, so the person
	/// sees it has the access; a helper just carries on.
	public func allowedReply(changed: Bool) -> String {
		let head =
			changed
			? "I've allowed you \(level.words) to \(displayName). Carry on with the work."
			: "You already have \(level.words) to \(displayName). Carry on with the work."
		return replyToSession ? head : head + " Reply with one short line to say you have it."
	}

	/// What the person says back after "Allow in this chat", worded as the web does.
	public func chatAllowedReply() -> String {
		let head =
			"I've allowed you more access to \(displayName) for the next \(chatLift?.hours ?? 0) hours, in this chat only. Carry on with the work."
		return replyToSession ? head : head + " Reply with one short line to say you have it."
	}

	public var declinedReply: String {
		"Not now: please don't use \(displayName) yet. Carry on without it, or tell me what you need instead."
	}
}

/// Where an access request stands, read from the integration list so a card scrolled back to
/// says what happened instead of offering the buttons again.
public enum IntegrationAccessState: Equatable, Sendable {
	case unknown
	case ask
	case allowed
	/// Disconnected or removed since the agent asked.
	case gone
}

public struct IntegrationAccessResult: Equatable, Sendable {
	/// False when the agent already had at least that access.
	public var changed: Bool
	/// True when the idle session was stopped, so the reply starts a fresh one that knows its new access.
	public var relaunched: Bool
}

/// How long Not now waits for the count to be recorded before it carries on.
public let integrationDeclineTimeout: Duration = .seconds(3)

public enum IntegrationAccessScope: Sendable {
	/// A standing level, as in Settings.
	case always
	/// A higher level in the chat that asked, for a few hours.
	case chat
}

public protocol IntegrationAccessing: Sendable {
	func state(for request: IntegrationAccessRequest, agentID: String) async -> IntegrationAccessState
	func allow(_ request: IntegrationAccessRequest, scope: IntegrationAccessScope) async throws -> IntegrationAccessResult
	/// Counts a Not now press for the Allow rate. Never throws and never waits past the timeout: the
	/// message to the agent is what a reload reads, so the decline does not depend on this.
	func recordDecline(_ request: IntegrationAccessRequest) async
}

public struct APIIntegrationAccessSource: IntegrationAccessing {
	private let client: Client
	private let workspaceID: String

	public init(client: Client, workspaceID: String) {
		self.client = client
		self.workspaceID = workspaceID
	}

	public func state(for request: IntegrationAccessRequest, agentID: String) async -> IntegrationAccessState {
		guard
			let output = try? await client.get_sol_api_sol_integrations(
				.init(headers: .init(x_hyphen_workspace_hyphen_id: workspaceID))),
			case .ok(let ok) = output, let rows = try? ok.body.json
		else { return .unknown }
		guard let row = rows.first(where: { $0.id == request.integrationID }), row.status == "active" else {
			return .gone
		}
		// An agent's own entry wins over the default for agents without one, and so do its groups.
		let grant = row.agentGrants?.first { $0.actorId == agentID }
		let current = grant?.access.rawValue ?? row.defaultAgentAccess?.rawValue ?? "none"
		let ranks = ["none": 0, "read": 1, "draft": 2, "read_write": 3]
		let rank = ranks[current] ?? 0
		// The two sources are different generated types, so each is read as plain level names.
		let have: [String: String]? =
			grant != nil
			? grant?.groupLevels?.additionalProperties.mapValues(\.rawValue)
			: row.defaultGroupLevels?.additionalProperties.mapValues(\.rawValue)
		// A group the agent asked for is covered when its own level for it, else its level above, is enough.
		let groupsCovered = request.groups.allSatisfy { group in
			(ranks[have?[group.key] ?? current] ?? 0) >= group.level.rank
		}
		return rank >= request.level.rank && groupsCovered ? .allowed : .ask
	}

	public func allow(_ request: IntegrationAccessRequest, scope: IntegrationAccessScope) async throws -> IntegrationAccessResult {
		let output = try await client.post_sol_api_sol_integrations_sol__lcub_id_rcub__sol_allow_hyphen_access(
			.init(
				path: .init(id: request.integrationID),
				headers: .init(x_hyphen_workspace_hyphen_id: workspaceID),
				body: .json(
					.init(
						sessionId: request.sessionID, level: Self.wireLevel(request.level),
						scope: scope == .chat ? .chat : .always, groups: Self.wireGroups(request.groups)))))
		switch output {
		case .ok(let ok):
			let body = try ok.body.json
			return IntegrationAccessResult(changed: body.changed, relaunched: body.relaunch == .stopped)
		case .forbidden:
			throw KeychainAccessError(L10n.tr("Only the person who connected this or a workspace admin can allow it."))
		// The server says why (a custom tool server asked for read access, the session is gone, the
		// connection is no longer active), as the web's card does; "try again" would never work.
		case .badRequest(let bad):
			throw KeychainAccessError(Self.refusal((try? bad.body.json)?.error.message))
		case .notFound(let missing):
			throw KeychainAccessError(Self.refusal((try? missing.body.json)?.error.message))
		case .conflict(let conflict):
			throw KeychainAccessError(Self.refusal((try? conflict.body.json)?.error.message))
		default:
			throw KeychainAccessError(L10n.tr("Couldn't allow it. Try again."))
		}
	}

	public func recordDecline(_ request: IntegrationAccessRequest) async {
		let client = client
		let workspaceID = workspaceID
		await withTaskGroup(of: Void.self) { group in
			group.addTask {
				_ = try? await client.post_sol_api_sol_integrations_sol__lcub_id_rcub__sol_decline_hyphen_from_hyphen_chat(
					.init(
						path: .init(id: request.integrationID),
						headers: .init(x_hyphen_workspace_hyphen_id: workspaceID),
						body: .json(.init(sessionId: request.sessionID))))
			}
			group.addTask { try? await Task.sleep(for: integrationDeclineTimeout) }
			// Whichever finishes first: the call, or the timer.
			await group.next()
			group.cancelAll()
		}
	}

	private typealias AllowBody =
		Operations.post_sol_api_sol_integrations_sol__lcub_id_rcub__sol_allow_hyphen_access.Input.Body.jsonPayload

	/// The groups the agent asked for, as the allow call takes them. Nil when it asked for none, so the
	/// call is the one an older server knows.
	private static func wireGroups(_ groups: [IntegrationAccessRequest.AskedGroup]) -> AllowBody.groupsPayload? {
		guard !groups.isEmpty else { return nil }
		var levels: [String: AllowBody.groupsPayload.additionalPropertiesPayload] = [:]
		for group in groups {
			let level: AllowBody.groupsPayload.additionalPropertiesPayload =
				switch group.level {
				case .read: .read
				case .draft: .draft
				case .readWrite: .read_write
				}
			levels[group.key] = level
		}
		return AllowBody.groupsPayload(additionalProperties: levels)
	}

	/// The level as the allow-access route names it. `.draft` exists once the generated client is
	/// regenerated from the OpenAPI snapshot that lists Draft.
	private static func wireLevel(_ level: IntegrationAccessRequest.Level)
		-> Operations.post_sol_api_sol_integrations_sol__lcub_id_rcub__sol_allow_hyphen_access.Input.Body.jsonPayload.levelPayload
	{
		switch level {
		case .read: .read
		case .draft: .draft
		case .readWrite: .read_write
		}
	}

	static func refusal(_ serverMessage: String?) -> String {
		serverMessage.map { L10n.tr("Couldn't allow: {{reason}}", ["reason": $0]) } ?? L10n.tr("Couldn't allow it. Try again.")
	}
}

extension ChatMessage {
	/// This message carries a card whose answer is recorded as a `card_answer` (so reading the
	/// answer back is only worth doing for these).
	public var asksForAnswer: Bool {
		metadata?["keychain_access_request"] != nil || metadata?["integration_access_request"] != nil
			|| metadata?["computer_request"] != nil || metadata?["mcp_server_request"] != nil
	}
}
