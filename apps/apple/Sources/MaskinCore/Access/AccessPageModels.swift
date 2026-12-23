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
	public var agents: [AccessAgent]
	public var things: [AccessThing]
	public var grants: [AccessGrant]
	public var floors: [AccessFloor]

	public init(
		canEdit: Bool, agents: [AccessAgent], things: [AccessThing], grants: [AccessGrant],
		floors: [AccessFloor]
	) {
		self.canEdit = canEdit
		self.agents = agents
		self.things = things
		self.grants = grants
		self.floors = floors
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
	public init(
		id: String, name: String, only: [String], hasGroupLevels: Bool = false,
		tools: [AccessTool] = [], groups: [AccessToolGroup] = []
	) {
		self.id = id
		self.name = name
		self.only = only
		self.hasGroupLevels = hasGroupLevels
		self.tools = tools
		self.groups = groups
	}

	enum CodingKeys: String, CodingKey { case id, name, only, hasGroupLevels, tools, groups }

	public init(from decoder: any Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		id = try c.decode(String.self, forKey: .id)
		name = try c.decode(String.self, forKey: .name)
		only = try c.decode([String].self, forKey: .only)
		hasGroupLevels = try c.decode(Bool.self, forKey: .hasGroupLevels)
		tools = try c.decodeIfPresent([AccessTool].self, forKey: .tools) ?? []
		groups = try c.decodeIfPresent([AccessToolGroup].self, forKey: .groups) ?? []
	}

	public var choices: [AccessRung] { only.compactMap { AccessRung(rawValue: $0) } }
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
	public var plainName: String {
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
	public init(
		rung: String, audience: String? = nil, initiator: String? = nil, maxAmount: Double? = nil,
		maxPerDay: Int? = nil
	) {
		self.rung = rung
		self.audience = audience
		self.initiator = initiator
		self.maxAmount = maxAmount
		self.maxPerDay = maxPerDay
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
