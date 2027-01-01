import Foundation

/// The gate's decision records, as `GET /api/gate-records` sends them. Same shapes as
/// `apps/dev/src/lib/mandates/why.ts` and `replay.ts`; the web Why page reads the same three routes.

/// What the gate answered.
public enum GateOutcome: String, Codable, Sendable, Equatable {
	case allow, check, ask, refuse
}

/// What started a run. Anything the app does not recognise reads as `unknown`, which is its own
/// value and is never shown as a person.
public enum GateInitiator: String, Codable, Sendable, Equatable {
	case person, routine, agent, unknown

	public init(from decoder: any Decoder) throws {
		let raw = try decoder.singleValueContainer().decode(String.self)
		self = GateInitiator(rawValue: raw) ?? .unknown
	}

	/// A routine, another agent or something unknown: no person started or watched the run.
	public var isNobodyWatching: Bool { self != .person }
}

/// One link of the chain: recorded with its value, or not recorded. A link the records do not hold
/// is shown as "Not recorded", never left empty.
public enum GateLinked<Value: Codable & Sendable & Equatable>: Codable, Sendable, Equatable {
	case recorded(Value)
	case notRecorded

	private enum CodingKeys: String, CodingKey { case recorded, value }

	public init(from decoder: any Decoder) throws {
		let container = try decoder.container(keyedBy: CodingKeys.self)
		let isRecorded = try container.decodeIfPresent(Bool.self, forKey: .recorded) ?? false
		if isRecorded, let value = try container.decodeIfPresent(Value.self, forKey: .value) {
			self = .recorded(value)
		} else {
			self = .notRecorded
		}
	}

	public func encode(to encoder: any Encoder) throws {
		var container = encoder.container(keyedBy: CodingKeys.self)
		switch self {
		case .recorded(let value):
			try container.encode(true, forKey: .recorded)
			try container.encode(value, forKey: .value)
		case .notRecorded:
			try container.encode(false, forKey: .recorded)
		}
	}

	public var value: Value? {
		if case .recorded(let value) = self { value } else { nil }
	}
}

public struct GateWording: Codable, Sendable, Equatable {
	public var cause: String
	public var changedBy: String
	public var text: String
}

public struct GateAgentRef: Codable, Sendable, Equatable {
	public var id: String
	public var name: String?
}

public struct GateStartedBy: Codable, Sendable, Equatable {
	public var eventId: Int
	public var action: String
	public var at: String?
}

public struct GateSessionRef: Codable, Sendable, Equatable {
	public var id: String
	public var spawnedBySessionId: String?
	public var conversationId: String?
}

public struct GateModelRef: Codable, Sendable, Equatable {
	public var provider: String?
	public var model: String?
}

public struct GateRuleRef: Codable, Sendable, Equatable {
	public var rule: String
	public var rowId: String?
	public var tier: String?
	public var floorId: String?
}

public struct GateCheckRef: Codable, Sendable, Equatable {
	public var result: String
	public var sourceTag: String?
}

public struct GateOutcomeEvent: Codable, Sendable, Equatable {
	public var eventId: Int
	public var at: String?
	public var outcome: String
	public var done: String
	public var reference: String?
}

public struct GateRowChange: Codable, Sendable, Equatable {
	public var eventId: Int
	public var at: String?
	public var kind: String
	public var rowId: String
	public var detail: String
}

public struct GateDecision: Codable, Sendable, Equatable, Identifiable {
	public var eventId: Int
	public var at: String?
	public var outcome: GateOutcome
	public var wording: GateWording
	public var rehearsed: Bool
	public var initiator: GateInitiator
	public var nobodyWatching: Bool
	public var agent: GateLinked<GateAgentRef>
	public var startedBy: GateLinked<GateStartedBy>
	public var session: GateLinked<GateSessionRef>
	public var model: GateLinked<GateModelRef>
	public var rule: GateLinked<GateRuleRef>
	public var check: GateLinked<GateCheckRef>
	public var decidedBy: GateLinked<String>
	public var shadow: GateLinked<String>
	public var outcomes: [GateOutcomeEvent]
	public var result: GateLinked<GateOutcomeEvent>
	public var rowChanges: [GateRowChange]
	public var replayable: Bool
	public var corrects: Int?

	public var id: Int { eventId }
}

/// The chain behind one object or session, oldest decision first.
public struct GateWhyChain: Codable, Sendable, Equatable {
	public var entityId: String
	public var decisions: [GateDecision]
}

public struct GateRecordItem: Codable, Sendable, Equatable, Identifiable {
	public var eventId: Int
	public var at: String?
	public var entityType: String
	public var entityId: String
	public var agentId: String?
	public var kind: String?
	public var outcome: GateOutcome?
	public var initiator: GateInitiator
	public var nobodyWatching: Bool
	public var rehearsed: Bool

	public var id: Int { eventId }
}

public struct GateRecordPage: Codable, Sendable, Equatable {
	public var items: [GateRecordItem]
	public var nextCursor: Int?

	private enum CodingKeys: String, CodingKey {
		case items
		case nextCursor = "next_cursor"
	}
}

/// The controls a Replay compares, in the order the page shows them.
public enum GateReplayControl: String, Codable, Sendable, Equatable {
	case level, row, floor
	case ownWork = "own_work"
	case initiator, checker, window
}

public struct GateReplayRow: Codable, Sendable, Equatable, Identifiable {
	public var control: GateReplayControl
	public var before: String
	public var now: String
	public var differs: Bool
	public var note: String?

	public var id: GateReplayControl { control }
}

/// What a recorded decision would be under today's rules. Reads only.
public enum GateReplayResult: Sendable, Equatable {
	case ok(
		thenOutcome: GateOutcome, nowOutcome: GateOutcome, changed: Bool, summary: String,
		rows: [GateReplayRow])
	/// A record made before the inputs were stored: it is not replayed, and says so.
	case inputsNotRecorded(message: String)
}

extension GateReplayResult: Decodable {
	private enum CodingKeys: String, CodingKey {
		case status, thenOutcome, nowOutcome, changed, summary, rows, message
	}

	public init(from decoder: any Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		switch try c.decode(String.self, forKey: .status) {
		case "ok":
			self = .ok(
				thenOutcome: try c.decode(GateOutcome.self, forKey: .thenOutcome),
				nowOutcome: try c.decode(GateOutcome.self, forKey: .nowOutcome),
				changed: try c.decode(Bool.self, forKey: .changed),
				summary: try c.decode(String.self, forKey: .summary),
				rows: try c.decode([GateReplayRow].self, forKey: .rows))
		default:
			self = .inputsNotRecorded(
				message: try c.decodeIfPresent(String.self, forKey: .message)
					?? L10n.tr("Inputs not recorded."))
		}
	}
}
