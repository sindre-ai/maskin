import Foundation

/// The rungs of the one access page, in order. Same words as the web page. A direct tool call can
/// only be Off, Read, Ask or Do today, so the server lists those in `only` for each thing.
public enum AccessRung: String, CaseIterable, Sendable {
	case off, read, ask, check, tell, `do`

	public var label: String {
		switch self {
		case .off: "Off"
		case .read: "Read"
		case .ask: "Ask"
		case .check: "Check then do"
		case .tell: "Do and tell"
		case .do: "Do"
		}
	}

	public var line: String {
		switch self {
		case .off: "Cannot use it. The tools are not given to the agent."
		case .read: "Can look, never change anything."
		case .ask: "Prepares the change. A person says yes first."
		case .check: "Does it once a check passes."
		case .tell: "Does it, then tells a person."
		case .do: "Does it alone."
		}
	}

	/// The integration level this rung is saved as today, until the grants table takes over.
	/// Check then do and Do and tell have no level of their own on a tool call.
	var integrationAccess: String? {
		switch self {
		case .off: "none"
		case .read: "read"
		case .ask: "draft"
		case .do: "read_write"
		case .check, .tell: nil
		}
	}
}

/// `GET /api/mandates/grants-page`. Same shape as `apps/dev/src/lib/mandates/grants-page.ts`.
public struct AccessPageSnapshot: Decodable, Equatable, Sendable {
	public var canEdit: Bool
	/// Every Stop that is on now. Empty when nothing is stopped.
	public var stops: [AccessStop]
	public var agents: [AccessAgent]
	public var things: [AccessThing]
	public var grants: [AccessGrant]
	public var floors: [AccessFloor]

	public init(
		canEdit: Bool, stops: [AccessStop] = [], agents: [AccessAgent], things: [AccessThing],
		grants: [AccessGrant], floors: [AccessFloor]
	) {
		self.canEdit = canEdit
		self.stops = stops
		self.agents = agents
		self.things = things
		self.grants = grants
		self.floors = floors
	}

	private enum CodingKeys: String, CodingKey {
		case canEdit, stops, agents, things, grants, floors
	}

	public init(from decoder: any Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		canEdit = try container.decode(Bool.self, forKey: .canEdit)
		// A server that predates Stop sends no list: nothing is stopped.
		stops = try container.decodeIfPresent([AccessStop].self, forKey: .stops) ?? []
		agents = try container.decode([AccessAgent].self, forKey: .agents)
		things = try container.decode([AccessThing].self, forKey: .things)
		grants = try container.decode([AccessGrant].self, forKey: .grants)
		floors = try container.decode([AccessFloor].self, forKey: .floors)
	}
}

/// One Stop that is on now. `agent` nil is the Stop of the whole workspace.
public struct AccessStop: Decodable, Equatable, Sendable {
	public var agent: String?
	/// The person who pressed it, by name. Nil when that person is gone.
	public var by: String?
	/// ISO time of the press.
	public var at: String
	/// Why the agent paused itself ("Paused after 14 sends"). Nil when a person paused it.
	public var reason: String?
	public init(agent: String?, by: String?, at: String, reason: String? = nil) {
		self.agent = agent
		self.by = by
		self.at = at
		self.reason = reason
	}

	/// Who pressed it, in words. Same word as the web page.
	public var who: String { by ?? "Someone" }

	/// The press as a date, or nil if the server sent something else.
	public var date: Date? {
		let plain = ISO8601DateFormatter()
		let fractional = ISO8601DateFormatter()
		fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
		return fractional.date(from: at) ?? plain.date(from: at)
	}
}

public struct AccessAgent: Decodable, Equatable, Identifiable, Sendable {
	public var id: String
	public var name: String
	public init(id: String, name: String) {
		self.id = id
		self.name = name
	}
}

public struct AccessThing: Decodable, Equatable, Identifiable, Sendable {
	public var id: String
	public var name: String
	/// The rung names a person may pick here.
	public var only: [String]
	public var hasGroupLevels: Bool
	/// The tools the server names for this thing. Empty when none are named.
	public var tools: [AccessTool]
	public var groups: [AccessToolGroup]
	/// Tools whose definition changed since a person approved them. Empty when none did.
	public var changedTools: [String]
	/// What a person decided about a tool server. Nil for anything that is not one.
	public var trust: AccessTrust?
	public init(
		id: String, name: String, only: [String], hasGroupLevels: Bool = false,
		tools: [AccessTool] = [], groups: [AccessToolGroup] = [], changedTools: [String] = [],
		trust: AccessTrust? = nil
	) {
		self.id = id
		self.name = name
		self.only = only
		self.hasGroupLevels = hasGroupLevels
		self.tools = tools
		self.groups = groups
		self.changedTools = changedTools
		self.trust = trust
	}

	enum CodingKeys: String, CodingKey {
		case id, name, only, hasGroupLevels, tools, groups, changedTools, trust
	}

	public init(from decoder: any Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		id = try c.decode(String.self, forKey: .id)
		name = try c.decode(String.self, forKey: .name)
		only = try c.decode([String].self, forKey: .only)
		hasGroupLevels = try c.decode(Bool.self, forKey: .hasGroupLevels)
		tools = try c.decodeIfPresent([AccessTool].self, forKey: .tools) ?? []
		groups = try c.decodeIfPresent([AccessToolGroup].self, forKey: .groups) ?? []
		changedTools = try c.decodeIfPresent([String].self, forKey: .changedTools) ?? []
		trust = try c.decodeIfPresent(AccessTrust.self, forKey: .trust)
	}

	public var choices: [AccessRung] { only.compactMap { AccessRung(rawValue: $0) } }
}

/// What a person decided about a tool server: Trusted, Not trusted yet, Changed or Flagged. The
/// label is the word to show, never Verified or Safe. Same words as the web page.
public struct AccessTrust: Decodable, Equatable, Sendable {
	/// `trusted`, `unknown`, `changed` or `flagged`.
	public var state: String
	public var label: String
	/// Who trusted it and when. Nil until somebody did.
	public var trustedBy: String?
	public var trustedAt: String?
	/// Tools a trusted server lists that nobody approved yet.
	public var newTools: [String]
	public var flaggedTools: [String]
	/// Runs inside the agent: trust names the exact command, and Maskin cannot pause a single tool.
	public var declared: Bool
	/// Its command names no exact version, so it cannot be trusted as it is.
	public var unpinned: Bool

	public init(
		state: String, label: String, trustedBy: String? = nil, trustedAt: String? = nil,
		newTools: [String] = [], flaggedTools: [String] = [], declared: Bool = false,
		unpinned: Bool = false
	) {
		self.state = state
		self.label = label
		self.trustedBy = trustedBy
		self.trustedAt = trustedAt
		self.newTools = newTools
		self.flaggedTools = flaggedTools
		self.declared = declared
		self.unpinned = unpinned
	}
}

/// What a tool does, in one word. Same words as the web page.
public enum AccessToolTag: String, Sendable {
	case read, change, send, spend, delete

	public var label: String {
		switch self {
		case .read: "Looks"
		case .change: "Changes things"
		case .send: "Sends"
		case .spend: "Spends money"
		case .delete: "Deletes"
		}
	}
}

public struct AccessTool: Decodable, Equatable, Identifiable, Sendable {
	public var name: String
	public var tag: String
	/// The key of the group the tool is in, or nil when it follows the thing's rung.
	public var group: String?
	public var id: String { name }
	public init(name: String, tag: String, group: String? = nil) {
		self.name = name
		self.tag = tag
		self.group = group
	}

	public var tagValue: AccessToolTag? { AccessToolTag(rawValue: tag) }

	/// The tool's own name read aloud: a prefix before a double underscore goes, underscores and
	/// hyphens become spaces, the first letter is a capital.
	public var plainName: String { Self.plainName(of: name) }

	/// The same reading for a bare tool name, such as one in a thing's changed list.
	public static func plainName(of name: String) -> String {
		var bare = name
		if let range = name.range(of: "__", options: .backwards) { bare = String(name[range.upperBound...]) }
		let spaced = bare.split(whereSeparator: { $0 == "_" || $0 == "-" }).joined(separator: " ")
		return spaced.prefix(1).uppercased() + spaced.dropFirst()
	}
}

public struct AccessToolGroup: Decodable, Equatable, Sendable {
	public var key: String
	public var label: String
	public init(key: String, label: String) {
		self.key = key
		self.label = label
	}
}

/// One rule that narrows a grant: a scope in words and caps in numbers.
public struct AccessLimit: Decodable, Equatable, Sendable {
	public var rung: String
	public var audience: String?
	public var initiator: String?
	public var maxAmount: Double?
	public var maxPerDay: Int?
	/// The action types the rule covers. Nil covers every type.
	public var actionTypes: [String]?
	public init(
		rung: String, audience: String? = nil, initiator: String? = nil, maxAmount: Double? = nil,
		maxPerDay: Int? = nil, actionTypes: [String]? = nil
	) {
		self.rung = rung
		self.audience = audience
		self.initiator = initiator
		self.maxAmount = maxAmount
		self.maxPerDay = maxPerDay
		self.actionTypes = actionTypes
	}

	static let audienceWords: [String: String] = [
		"internal": "Inside the workspace",
		"existing_thread": "On a thread they wrote in",
		"warm_contact": "To a warm contact",
		"first_contact": "To a first contact",
		"public": "In public",
	]
	static let initiatorWords: [String: String] = [
		"person": "When a person started it",
		"routine": "When a routine started it",
		"agent": "When an agent started it",
		"unknown": "When the start is not known",
	]

	/// The rule in one line, the same words as the web page.
	public var line: String {
		var parts = [AccessRung(rawValue: rung)?.label ?? rung]
		if let audience { parts.append(Self.audienceWords[audience] ?? audience) }
		if let initiator { parts.append(Self.initiatorWords[initiator] ?? initiator) }
		if let maxAmount {
			let shown = maxAmount == maxAmount.rounded() ? String(Int(maxAmount)) : String(maxAmount)
			parts.append("Up to \(shown)")
		}
		if let maxPerDay { parts.append("At most \(maxPerDay) a day") }
		if let actionTypes, !actionTypes.isEmpty {
			parts.append("Only " + actionTypes.map { WhoMayWords.actionType($0) }.joined(separator: ", "))
		}
		return parts.joined(separator: " · ")
	}
}

public struct AccessGrant: Decodable, Equatable, Sendable {
	public var agent: String
	public var thing: String
	public var rung: String
	public var narrowedBy: Int
	/// The rung of a group of tools for this agent, where the server holds one. Others follow `rung`.
	public var groupRungs: [String: String]
	public var limits: [AccessLimit]
	public init(
		agent: String, thing: String, rung: String, narrowedBy: Int = 0,
		groupRungs: [String: String] = [:], limits: [AccessLimit] = []
	) {
		self.agent = agent
		self.thing = thing
		self.rung = rung
		self.narrowedBy = narrowedBy
		self.groupRungs = groupRungs
		self.limits = limits
	}

	enum CodingKeys: String, CodingKey { case agent, thing, rung, narrowedBy, groupRungs, limits }

	public init(from decoder: any Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		agent = try c.decode(String.self, forKey: .agent)
		thing = try c.decode(String.self, forKey: .thing)
		rung = try c.decode(String.self, forKey: .rung)
		narrowedBy = try c.decode(Int.self, forKey: .narrowedBy)
		groupRungs = try c.decodeIfPresent([String: String].self, forKey: .groupRungs) ?? [:]
		limits = try c.decodeIfPresent([AccessLimit].self, forKey: .limits) ?? []
	}
}

public struct AccessFloor: Decodable, Equatable, Identifiable, Sendable {
	public var id: String
	public var name: String
	public init(id: String, name: String) {
		self.id = id
		self.name = name
	}
}

/// `GET /api/mandates/who-may?thing=`. Same shape as `apps/dev/src/lib/mandates/who-may.ts`.
public struct WhoMaySheetData: Decodable, Equatable, Sendable {
	public var canEdit: Bool
	public var agents: [AccessAgent]
	public var capabilities: [WhoMayCapability]

	public init(canEdit: Bool, agents: [AccessAgent], capabilities: [WhoMayCapability]) {
		self.canEdit = canEdit
		self.agents = agents
		self.capabilities = capabilities
	}
}

/// One capability a thing covers (its tool calls, or one kind of send) with the rules that narrow it.
public struct WhoMayCapability: Decodable, Equatable, Identifiable, Sendable {
	public struct Scopes: Decodable, Equatable, Sendable {
		public var audience: Bool
		public var initiator: Bool
		public init(audience: Bool, initiator: Bool) {
			self.audience = audience
			self.initiator = initiator
		}
	}

	public var kind: String
	public var label: String
	/// The steps a rule on this capability may take, as the server names them.
	public var tiers: [String]
	public var scopes: Scopes
	/// false when the rules for this capability moved to the new store: shown, not changed here.
	public var editable: Bool
	public var rules: [WhoMayRule]
	public var id: String { kind }

	public init(
		kind: String, label: String, tiers: [String], scopes: Scopes, editable: Bool,
		rules: [WhoMayRule]
	) {
		self.kind = kind
		self.label = label
		self.tiers = tiers
		self.scopes = scopes
		self.editable = editable
		self.rules = rules
	}
}

/// One rule: who it covers, to whom, who started the run, the caps, and the one sentence the
/// For You card uses for it. The words come from the server, so both screens say the same thing.
public struct WhoMayRule: Decodable, Equatable, Identifiable, Sendable {
	public var id: String
	public var agentId: String?
	public var agentName: String?
	public var audience: String?
	public var initiator: String?
	public var tier: String
	public var maxAmount: Double?
	public var maxPerDay: Int?
	/// The action types the rule covers. Nil covers every type.
	public var actionTypes: [String]?
	public var sentence: String

	public init(
		id: String, agentId: String? = nil, agentName: String? = nil, audience: String? = nil,
		initiator: String? = nil, tier: String, maxAmount: Double? = nil, maxPerDay: Int? = nil,
		actionTypes: [String]? = nil, sentence: String
	) {
		self.id = id
		self.agentId = agentId
		self.agentName = agentName
		self.audience = audience
		self.initiator = initiator
		self.tier = tier
		self.maxAmount = maxAmount
		self.maxPerDay = maxPerDay
		self.actionTypes = actionTypes
		self.sentence = sentence
	}
}

/// What a person typed in the rule editor, before it is saved.
public struct WhoMayRuleDraft: Equatable, Sendable {
	public var kind: String
	public var agentId: String?
	public var tier: String
	public var audience: String?
	public var initiator: String?
	public var maxAmount: Double?
	public var maxPerDay: Int?
	/// The action types the rule covers. Nil covers every type.
	public var actionTypes: [String]?
	/// The rule being changed, when there is one.
	public var replaces: WhoMayRule?

	public init(
		kind: String, agentId: String? = nil, tier: String, audience: String? = nil,
		initiator: String? = nil, maxAmount: Double? = nil, maxPerDay: Int? = nil,
		actionTypes: [String]? = nil, replaces: WhoMayRule? = nil
	) {
		self.kind = kind
		self.agentId = agentId
		self.tier = tier
		self.audience = audience
		self.initiator = initiator
		self.maxAmount = maxAmount
		self.maxPerDay = maxPerDay
		self.actionTypes = actionTypes
		self.replaces = replaces
	}

	/// A rule is keyed on its scope. When the scope moved, saving writes a new rule and the old one goes.
	var scopeMoved: Bool {
		guard let old = replaces else { return false }
		return old.agentId != agentId || old.audience != audience || old.initiator != initiator
	}
}

/// The words for the steps and scopes, the same as the web sheet.
public enum WhoMayWords {
	public static func tier(_ raw: String) -> String {
		switch raw {
		case "ask": "Ask a person first"
		case "check_then_do": "Check, then do"
		case "do_and_tell": "Do, then tell a person"
		default: raw
		}
	}

	public static func audience(_ raw: String) -> String {
		switch raw {
		case "internal": "Inside the workspace"
		case "existing_thread": "An existing thread"
		case "warm_contact": "Someone we know"
		case "first_contact": "Someone new"
		case "public": "In public"
		default: raw
		}
	}

	public static func initiator(_ raw: String) -> String {
		switch raw {
		case "person": "A person"
		case "routine": "A routine"
		case "agent": "Another agent"
		case "unknown": "Not known"
		default: raw
		}
	}

	public static let audiences = [
		"internal", "existing_thread", "warm_contact", "first_contact", "public",
	]
	public static let initiators = ["person", "routine", "agent", "unknown"]

	public static func actionType(_ raw: String) -> String {
		switch raw {
		case "create": "Create"
		case "update": "Update"
		case "send": "Send"
		case "post": "Post"
		case "delete": "Delete"
		case "remove": "Remove"
		default: raw
		}
	}

	public static let actionTypes = ["create", "update", "send", "post", "delete", "remove"]
}

/// One switch of a new protection. `GET /api/access/protections`. Off means it only counts.
public struct AccessProtection: Decodable, Equatable, Identifiable, Sendable {
	public var protection: String
	public var mode: String
	public var wouldHaveStopped30Days: Int
	public var decideBy: String?
	/// On from day one: there is no switch back.
	public var locked: Bool

	public var id: String { protection }
	public var isOn: Bool { mode == "on" }

	public init(
		protection: String, mode: String, wouldHaveStopped30Days: Int = 0, decideBy: String? = nil,
		locked: Bool = false
	) {
		self.protection = protection
		self.mode = mode
		self.wouldHaveStopped30Days = wouldHaveStopped30Days
		self.decideBy = decideBy
		self.locked = locked
	}

	enum CodingKeys: String, CodingKey {
		case protection, mode, locked
		case wouldHaveStopped30Days = "would_have_stopped_30_days"
		case decideBy = "decide_by"
	}

	/// The words for this protection, the same as on the web page. Nil for one the page does not show
	/// (Stop is a person's own command, with its own button).
	public var words: (name: String, line: String)? {
		switch protection {
		case "outside_content":
			("Outside content ceiling",
				"A run started by something from outside the workspace can send only after a check and change only after a yes.")
		case "handoff_cap":
			("Handoff cap", "An agent started by another agent never goes above the agent that started it.")
		case "daily_cap":
			("Daily caps", "At the day count for sends, changes or deletes, the rest of the day asks first.")
		case "batch_hold":
			("Big batch hold", "A batch of more than 10 items waits on one card.")
		case "person_only_changes":
			("Person-only access changes",
				"Only a person changes a rung, a credential or a tool connection. An agent is refused.")
		default: nil
		}
	}
}

/// One held action. `GET /api/held-sends`. The sentence is the server's, shown unchanged: "Waiting,
/// cancel until 14:20" or "Sent 14:20". Cancel is open only while it waits, Mark wrong only after
/// it went, never Cancel after release.
public struct HeldAction: Decodable, Equatable, Identifiable, Sendable {
	public var id: String
	public var kind: String
	public var agentName: String?
	public var statusLine: String
	public var canCancel: Bool
	public var canMarkWrong: Bool

	public init(
		id: String, kind: String, agentName: String? = nil, statusLine: String,
		canCancel: Bool = false, canMarkWrong: Bool = false
	) {
		self.id = id
		self.kind = kind
		self.agentName = agentName
		self.statusLine = statusLine
		self.canCancel = canCancel
		self.canMarkWrong = canMarkWrong
	}

	/// "Writer: slack message", the same line as the web page. A kind with underscores reads as words.
	public var title: String {
		"\(agentName ?? "An agent"): \(kind.replacingOccurrences(of: "_", with: " "))"
	}

	enum CodingKeys: String, CodingKey {
		case id, kind, actions
		case agentName = "agent_name"
		case statusLine = "status_line"
	}

	private struct Taps: Decodable {
		var cancel: Bool
		var markWrong: Bool
		enum CodingKeys: String, CodingKey {
			case cancel
			case markWrong = "mark_wrong"
		}
	}

	public init(from decoder: any Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		id = try c.decode(String.self, forKey: .id)
		kind = try c.decode(String.self, forKey: .kind)
		agentName = try c.decodeIfPresent(String.self, forKey: .agentName)
		statusLine = try c.decode(String.self, forKey: .statusLine)
		let taps = try c.decode(Taps.self, forKey: .actions)
		canCancel = taps.cancel
		canMarkWrong = taps.markWrong
	}
}

struct HeldActionsResponse: Decodable {
	var heldSends: [HeldAction]
	enum CodingKeys: String, CodingKey { case heldSends = "held_sends" }
}

struct AccessProtectionsResponse: Decodable {
	var protections: [AccessProtection]
}
