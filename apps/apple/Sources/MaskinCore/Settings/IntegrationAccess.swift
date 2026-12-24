import Foundation
import Observation

/// What an agent may do with an integration. There is no write-only level. Read looks, Draft
/// prepares something a person checks, Full access (stored as `read_write`) also sends, posts,
/// books and deletes.
public enum AgentAccess: String, Sendable, Equatable, CaseIterable {
	case none, read, draft, readWrite = "read_write"

	/// The server's own wording (`AGENT_ACCESS_LABELS`).
	public var label: String {
		switch self {
		case .none: L10n.tr("No access")
		case .read: L10n.tr("Read")
		case .draft: L10n.tr("Draft")
		case .readWrite: L10n.tr("Full access")
		}
	}

	/// Providers with a draft tool, so Draft is a real choice (`providerOffersDraft` in the shared
	/// package). On Slack and LinkedIn a send tool is the draft tool: at Draft it sends only what a
	/// person approved.
	private static let draftProviders: Set<String> = [
		"dinero", "gmail", "numina", "resend", "slack", "linkedin-unipile",
	]

	public static func offersDraft(provider: String?) -> Bool {
		provider.map { draftProviders.contains($0) } ?? false
	}

	/// The levels to pick from, strongest first. Draft only where the provider has it.
	public static func choices(provider: String?) -> [AgentAccess] {
		offersDraft(provider: provider) ? [.readWrite, .draft, .read, .none] : [.readWrite, .read, .none]
	}

	/// One line on what the level lets an agent do (`agentAccessEffectLine` in the shared package).
	public func effect(provider: String?) -> String {
		switch self {
		case .none: return L10n.tr("No tools")
		case .read: return L10n.tr("Read tools only; write tools are refused")
		case .draft:
			return provider == "dinero" || provider == "numina"
				? L10n.tr("Prepares, a person checks it in the product")
				: L10n.tr("Prepares, a person approves it, then it goes out")
		case .readWrite:
			switch provider {
			case "resend": return L10n.tr("Also sends from the agent’s own address, and deletes")
			case "dinero":
				return L10n.tr(
					"Also books vouchers and deletes. A booked voucher is only reversed by a counter-posting")
			default: return L10n.tr("Also sends, posts, books and deletes")
			}
		}
	}
}

/// One named group of actions a provider has (LinkedIn posts, Slack deletes). The API lists them
/// (`actionGroups` on the integrations list), so the app keeps no copy of the map.
public struct ActionGroup: Sendable, Equatable, Identifiable {
	public var key: String
	public var label: String
	/// Draft is a choice here. Without it the group takes Read or Full access only.
	public var draft: Bool
	public var id: String { key }
	public init(key: String, label: String, draft: Bool) {
		self.key = key
		self.label = label
		self.draft = draft
	}

	/// The levels to pick from for this group, strongest first.
	public var choices: [AgentAccess] { draft ? [.readWrite, .draft, .read] : [.readWrite, .read] }
}

/// Group key to level. A group left out follows the level of the row. Never `.none`.
public typealias GroupLevels = [String: AgentAccess]

extension AgentAccess {
	/// The one line next to a level in a group picker (`agentGroupEffectLine` in the shared package).
	public var groupEffect: String {
		switch self {
		case .none: L10n.tr("No tools")
		case .read: L10n.tr("Looks only. These actions are refused")
		case .draft: L10n.tr("Prepares, a person approves it, then it goes out")
		case .readWrite: L10n.tr("Does it directly, with no approval")
		}
	}
}

public struct IntegrationGrants: Sendable, Equatable {
	public var defaultAccess: AgentAccess
	public var byAgent: [String: AgentAccess]
	/// What a person set for action groups, for agents with no entry of their own.
	public var defaultGroups: GroupLevels
	/// What a person set for action groups on an agent's own entry.
	public var groupsByAgent: [String: GroupLevels]
	public init(
		defaultAccess: AgentAccess, byAgent: [String: AgentAccess], defaultGroups: GroupLevels = [:],
		groupsByAgent: [String: GroupLevels] = [:]
	) {
		self.defaultAccess = defaultAccess
		self.byAgent = byAgent
		self.defaultGroups = defaultGroups
		self.groupsByAgent = groupsByAgent
	}
}

/// One agent allowed to use the integration in a single chat ("Allow in this chat"). The server
/// leaves out grants that have run out.
public struct ChatGrant: Sendable, Equatable, Identifiable {
	public var id: String
	public var actorId: String
	/// Nil when it lasts until a person removes it.
	public var expiresAt: Date?
	public init(id: String, actorId: String, expiresAt: Date?) {
		self.id = id
		self.actorId = actorId
		self.expiresAt = expiresAt
	}

	/// "Only in one chat · expires Tue 14:30", worded as the web does.
	public var detail: String {
		guard let expiresAt else { return L10n.tr("Only in one chat") }
		return L10n.tr(
			"Only in one chat · expires {{when}}",
			["when": UIFormat.date(expiresAt, .dateTime.weekday(.abbreviated).hour().minute())])
	}
}

public protocol IntegrationAccessAPI: Sendable {
	func grants(integrationId: String) async throws -> IntegrationGrants
	func setGrant(integrationId: String, actorId: String, access: AgentAccess, idempotencyKey: String)
		async throws
	/// Saves an agent's level and its levels for action groups together. An empty `groups` clears them.
	func setGrant(
		integrationId: String, actorId: String, access: AgentAccess, groups: GroupLevels, idempotencyKey: String
	) async throws
	func chatGrants(integrationId: String) async throws -> [ChatGrant]
	/// The action groups this integration's provider has. Empty for a provider with none.
	func actionGroups(integrationId: String) async throws -> [ActionGroup]
	func removeChatGrant(integrationId: String, grantId: String, idempotencyKey: String) async throws
}

extension IntegrationAccessAPI {
	/// A source that knows no groups: nothing to show, nothing to save.
	public func actionGroups(integrationId: String) async throws -> [ActionGroup] { [] }
	public func setGrant(
		integrationId: String, actorId: String, access: AgentAccess, groups: GroupLevels, idempotencyKey: String
	) async throws {
		try await setGrant(
			integrationId: integrationId, actorId: actorId, access: access, idempotencyKey: idempotencyKey)
	}
}

/// Integrations › one integration › Agent access: which agents may use it, and how. An agent with
/// no row of its own gets the integration's default, which the page shows as that agent's level.
@MainActor
@Observable
public final class IntegrationAccessStore {
	public struct AgentRef: Identifiable, Sendable, Equatable {
		public var id: String
		public var name: String
		public init(id: String, name: String) {
			self.id = id
			self.name = name
		}
	}

	public enum Phase: Equatable, Sendable {
		case idle, loading, loaded
		case failed(String)
	}

	public private(set) var phase: Phase = .idle
	public private(set) var grants = IntegrationGrants(defaultAccess: .none, byAgent: [:])
	public private(set) var chatGrants: [ChatGrant] = []
	/// The action groups this provider has (LinkedIn posts, Slack deletes). Empty when it has none.
	public private(set) var actionGroups: [ActionGroup] = []
	public private(set) var busyIDs: Set<String> = []
	public private(set) var actionError: String?
	public let agents: [AgentRef]
	public let canManage: Bool
	/// The provider's id ("gmail"), which decides whether Draft is offered. Nil offers Read and Full.
	public let provider: String?

	@ObservationIgnored private let api: any IntegrationAccessAPI
	@ObservationIgnored private let integrationId: String

	public init(
		api: any IntegrationAccessAPI, integrationId: String, agents: [AgentRef], canManage: Bool,
		provider: String? = nil
	) {
		self.api = api
		self.provider = provider
		self.integrationId = integrationId
		self.agents = agents.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
		self.canManage = canManage
	}

	public func access(for agentId: String) -> AgentAccess {
		grants.byAgent[agentId] ?? grants.defaultAccess
	}

	/// What is set for the action groups of an agent: its own entry's, else the default's, the same
	/// rule as the level. Empty at No access, which switches everything off.
	public func groupLevels(for agentId: String) -> GroupLevels {
		guard access(for: agentId) != .none else { return [:] }
		return grants.byAgent[agentId] != nil ? (grants.groupsByAgent[agentId] ?? [:]) : grants.defaultGroups
	}

	/// The groups that differ from the agent's level, in words: "Posts: Full access · Messages: Draft".
	/// Nil when every group follows the level.
	public func groupSummary(for agentId: String) -> String? {
		let level = access(for: agentId)
		let levels = groupLevels(for: agentId)
		let parts = actionGroups.compactMap { group -> String? in
			guard let set = levels[group.key], set != level else { return nil }
			return "\(group.label): \(set.label)"
		}
		return parts.isEmpty ? nil : parts.joined(separator: " · ")
	}

	public func load() async {
		if phase != .loaded { phase = .loading }
		do {
			grants = try await api.grants(integrationId: integrationId)
			phase = .loaded
			// The page works without these: a failure to read them leaves what was shown.
			if let found = try? await api.chatGrants(integrationId: integrationId) { chatGrants = found }
			if let found = try? await api.actionGroups(integrationId: integrationId) { actionGroups = found }
		} catch {
			let message = (error as? SettingsError)?.message ?? L10n.tr("Couldn't load agent access.")
			if phase == .loaded { actionError = message } else { phase = .failed(message) }
		}
	}

	/// Takes away one chat-only grant. Not optimistic: the row goes once the server has deleted it,
	/// and a second Remove of a grant that is already gone reads as done.
	public func removeChatGrant(_ grant: ChatGrant) async {
		guard canManage, !busyIDs.contains(grant.id) else { return }
		busyIDs.insert(grant.id)
		actionError = nil
		defer { busyIDs.remove(grant.id) }
		do {
			try await api.removeChatGrant(
				integrationId: integrationId, grantId: grant.id, idempotencyKey: UUID().uuidString)
			chatGrants.removeAll { $0.id == grant.id }
		} catch {
			actionError = (error as? SettingsError)?.message ?? L10n.tr("Couldn't remove that chat access.")
		}
	}

	/// Optimistic; put back if the server refuses.
	public func set(_ access: AgentAccess, for agent: AgentRef) async {
		guard canManage, !busyIDs.contains(agent.id), self.access(for: agent.id) != access else { return }
		let before = grants.byAgent[agent.id]
		// An agent with no entry of its own that takes one keeps the groups it had from the default.
		let groupsBefore = grants.groupsByAgent[agent.id]
		if before == nil, !grants.defaultGroups.isEmpty { grants.groupsByAgent[agent.id] = grants.defaultGroups }
		grants.byAgent[agent.id] = access
		busyIDs.insert(agent.id)
		actionError = nil
		defer { busyIDs.remove(agent.id) }
		do {
			try await api.setGrant(
				integrationId: integrationId, actorId: agent.id, access: access,
				idempotencyKey: UUID().uuidString)
		} catch {
			// Only this agent's entry goes back; another agent's change may be in flight.
			grants.byAgent[agent.id] = before
			grants.groupsByAgent[agent.id] = groupsBefore
			actionError = (error as? SettingsError)?.message ?? L10n.tr("Couldn't change that agent's access.")
		}
	}
}

extension IntegrationAccessStore {
	/// Sets the level of one action group for an agent, or puts it back to follow the agent's level
	/// (`level` nil). Optimistic; put back if the server refuses. The agent's level is saved with the
	/// groups, so an agent that had no entry of its own gets one at the level it already has.
	public func setGroup(_ key: String, to level: AgentAccess?, for agent: AgentRef) async {
		guard canManage, !busyIDs.contains(agent.id) else { return }
		var next = groupLevels(for: agent.id)
		if let level { next[key] = level } else { next.removeValue(forKey: key) }
		await saveGroups(next, for: agent)
	}

	private func saveGroups(_ next: GroupLevels, for agent: AgentRef) async {
		let level = access(for: agent.id)
		let beforeAccess = grants.byAgent[agent.id]
		let beforeGroups = grants.groupsByAgent[agent.id]
		grants.byAgent[agent.id] = level
		grants.groupsByAgent[agent.id] = next
		busyIDs.insert(agent.id)
		actionError = nil
		defer { busyIDs.remove(agent.id) }
		do {
			try await api.setGrant(
				integrationId: integrationId, actorId: agent.id, access: level, groups: next,
				idempotencyKey: UUID().uuidString)
		} catch {
			// Only this agent's entry goes back; another agent's change may be in flight.
			grants.byAgent[agent.id] = beforeAccess
			grants.groupsByAgent[agent.id] = beforeGroups
			actionError = (error as? SettingsError)?.message ?? L10n.tr("Couldn't change that action.")
		}
	}
}

public struct APISettingsIntegrationAccessSource: IntegrationAccessAPI {
	private let http: SettingsHTTP
	public init(http: SettingsHTTP) { self.http = http }

	private struct Wire: Decodable {
		struct Grant: Decodable {
			var actorId: String
			var access: String
			var groupLevels: [String: String]?
		}
		var defaultAgentAccess: String
		var defaultGroupLevels: [String: String]?
		var grants: [Grant]
	}

	/// Group levels as the API sends them. A level the app does not know reads as Read, the safe side.
	static func groupLevels(_ wire: [String: String]?) -> GroupLevels {
		var out: GroupLevels = [:]
		for (key, raw) in wire ?? [:] {
			let level = AgentAccess(rawValue: raw) ?? .read
			out[key] = level == .none ? .read : level
		}
		return out
	}

	public func grants(integrationId: String) async throws -> IntegrationGrants {
		let (data, status) = try await http.send("GET", "api/integrations/\(integrationId)/grants")
		guard status == 200 else {
			throw SettingsHTTP.error(status: status, data: data, fallback: L10n.tr("Couldn't load agent access."))
		}
		let wire = try SettingsHTTP.decode(Wire.self, data)
		var byAgent: [String: AgentAccess] = [:]
		var groupsByAgent: [String: GroupLevels] = [:]
		for grant in wire.grants {
			byAgent[grant.actorId] = AgentAccess(rawValue: grant.access) ?? .none
			if let levels = grant.groupLevels, !levels.isEmpty {
				groupsByAgent[grant.actorId] = Self.groupLevels(levels)
			}
		}
		return IntegrationGrants(
			defaultAccess: AgentAccess(rawValue: wire.defaultAgentAccess) ?? .none, byAgent: byAgent,
			defaultGroups: Self.groupLevels(wire.defaultGroupLevels), groupsByAgent: groupsByAgent)
	}

	public func setGrant(
		integrationId: String, actorId: String, access: AgentAccess, idempotencyKey: String
	) async throws {
		let body = try JSONEncoder().encode(["access": access.rawValue])
		let (data, status) = try await http.send(
			"PUT", "api/integrations/\(integrationId)/grants/\(actorId)", body: body, key: idempotencyKey)
		guard status == 200 else {
			throw SettingsHTTP.error(
				status: status, data: data, fallback: L10n.tr("Couldn't change that agent's access."))
		}
	}

	private struct ListRow: Decodable {
		struct Grant: Decodable {
			var id: String
			var actorId: String
			var expiresAt: String?
		}
		struct Group: Decodable {
			var key: String
			var label: String
			var draft: Bool
		}
		var id: String
		var chatGrants: [Grant]?
		var actionGroups: [Group]?
	}

	/// The groups ride on the integration list too, so a provider's map has one source: the server.
	public func actionGroups(integrationId: String) async throws -> [ActionGroup] {
		let (data, status) = try await http.send("GET", "api/integrations")
		guard status == 200 else {
			throw SettingsHTTP.error(status: status, data: data, fallback: L10n.tr("Couldn't load agent access."))
		}
		let rows = try SettingsHTTP.decode([ListRow].self, data)
		return (rows.first { $0.id == integrationId }?.actionGroups ?? []).map {
			ActionGroup(key: $0.key, label: $0.label, draft: $0.draft)
		}
	}

	public func setGrant(
		integrationId: String, actorId: String, access: AgentAccess, groups: GroupLevels,
		idempotencyKey: String
	) async throws {
		/// An empty set clears the groups, which is `null` on the wire and not the same as leaving them out.
		struct Body: Encodable {
			var access: String
			var groupLevels: [String: String]
			func encode(to encoder: any Encoder) throws {
				var container = encoder.container(keyedBy: CodingKeys.self)
				try container.encode(access, forKey: .access)
				if groupLevels.isEmpty {
					try container.encodeNil(forKey: .groupLevels)
				} else {
					try container.encode(groupLevels, forKey: .groupLevels)
				}
			}
			enum CodingKeys: String, CodingKey { case access, groupLevels }
		}
		let body = try JSONEncoder().encode(
			Body(access: access.rawValue, groupLevels: groups.mapValues(\.rawValue)))
		let (data, status) = try await http.send(
			"PUT", "api/integrations/\(integrationId)/grants/\(actorId)", body: body, key: idempotencyKey)
		guard status == 200 else {
			throw SettingsHTTP.error(
				status: status, data: data, fallback: L10n.tr("Couldn't change that action."))
		}
	}

	/// The grants ride on the integration list, as they do for the web's Settings page.
	public func chatGrants(integrationId: String) async throws -> [ChatGrant] {
		let (data, status) = try await http.send("GET", "api/integrations")
		guard status == 200 else {
			throw SettingsHTTP.error(status: status, data: data, fallback: L10n.tr("Couldn't load chat access."))
		}
		let rows = try SettingsHTTP.decode([ListRow].self, data)
		return (rows.first { $0.id == integrationId }?.chatGrants ?? []).map {
			ChatGrant(id: $0.id, actorId: $0.actorId, expiresAt: Self.date($0.expiresAt))
		}
	}

	public func removeChatGrant(integrationId: String, grantId: String, idempotencyKey: String) async throws {
		let (data, status) = try await http.send(
			"DELETE", "api/integrations/\(integrationId)/chat-grants/\(grantId)", key: idempotencyKey)
		// Already gone (a second press, or removed on another device) is the state the person asked for.
		guard status == 200 || status == 404 else {
			throw SettingsHTTP.error(status: status, data: data, fallback: L10n.tr("Couldn't remove that chat access."))
		}
	}

	static func date(_ string: String?) -> Date? {
		guard let string else { return nil }
		return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(string))
			?? (try? Date.ISO8601FormatStyle().parse(string))
	}
}
