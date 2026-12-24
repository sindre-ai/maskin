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
	public init(id: String, name: String, only: [String], hasGroupLevels: Bool = false) {
		self.id = id
		self.name = name
		self.only = only
		self.hasGroupLevels = hasGroupLevels
	}

	public var choices: [AccessRung] { only.compactMap { AccessRung(rawValue: $0) } }
}

public struct AccessGrant: Decodable, Equatable, Sendable {
	public var agent: String
	public var thing: String
	public var rung: String
	public var narrowedBy: Int
	public init(agent: String, thing: String, rung: String, narrowedBy: Int = 0) {
		self.agent = agent
		self.thing = thing
		self.rung = rung
		self.narrowedBy = narrowedBy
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
