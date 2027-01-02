import Foundation

/// The spend cap a person can pick for one agent: a number of kr a day, or no cap at all.
public enum SpendCapChoice: Hashable, Sendable {
	case kr(Int)
	case noCap
}

/// The choices the server accepts (`PUT /api/access/agents/:id/limits`). Anything else is refused
/// there, so the dialog offers only these. Same values as the web dialog.
public enum AgentLimitChoices {
	public static let sendCaps = [10, 20, 50]
	public static let spendCaps: [SpendCapChoice] = [.kr(500), .kr(2000), .noCap]
	public static let cancelWindows = [1, 5, 15]

	/// "50 a day".
	public static func sendCapLabel(_ n: Int) -> String { "\(n) a day" }

	/// "2000 kr a day" or "No cap".
	public static func spendCapLabel(_ choice: SpendCapChoice) -> String {
		switch choice {
		case .kr(let n): "\(n) kr a day"
		case .noCap: "No cap"
		}
	}

	/// "1 minute" or "5 minutes".
	public static func minutes(_ n: Int) -> String { "\(n) \(n == 1 ? "minute" : "minutes")" }
}

/// What one agent did today against its caps and what waits to go out.
/// `GET /api/access/agents/:id/activity-today`. Ids, kinds and counts only: the server never sends
/// message text or arguments.
public struct AgentActivityToday: Decodable, Equatable, Sendable {
	public struct Count: Decodable, Equatable, Sendable, Identifiable {
		public var capability: String
		public var tag: String
		public var used: Int
		/// The cap for this tag today. Nil: nothing caps it.
		public var limit: Int?
		public var id: String { "\(capability):\(tag)" }

		public init(capability: String, tag: String, used: Int, limit: Int? = nil) {
			self.capability = capability
			self.tag = tag
			self.used = used
			self.limit = limit
		}

		/// "email (send)": the capability and tag as words.
		public var title: String {
			"\(AgentActivityToday.plain(capability)) (\(AgentActivityToday.plain(tag)))"
		}

		/// "7 of 20", or "7 today" when nothing caps it.
		public var text: String { AgentActivityToday.countText(used: used, limit: limit) }
	}

	public struct Spend: Decodable, Equatable, Sendable {
		public var usedKr: Int
		public var limitKr: Int?

		public init(usedKr: Int, limitKr: Int? = nil) {
			self.usedKr = usedKr
			self.limitKr = limitKr
		}

		enum CodingKeys: String, CodingKey {
			case usedKr = "used_kr"
			case limitKr = "limit_kr"
		}

		/// "120 of 500 kr", or "120 kr today" when nothing caps it.
		public var text: String {
			guard let limitKr else { return "\(usedKr) kr today" }
			return "\(usedKr) of \(limitKr) kr"
		}
	}

	/// What a person set. Nil for a field left at its default.
	public struct SetLimits: Decodable, Equatable, Sendable {
		public var sendCap: Int?
		public var spendCap: SpendCapChoice?
		public var cancelWindowMinutes: Int?

		public init(sendCap: Int? = nil, spendCap: SpendCapChoice? = nil, cancelWindowMinutes: Int? = nil) {
			self.sendCap = sendCap
			self.spendCap = spendCap
			self.cancelWindowMinutes = cancelWindowMinutes
		}

		enum CodingKeys: String, CodingKey {
			case sendCap = "send_cap"
			case spendCap = "spend_cap"
			case cancelWindowMinutes = "cancel_window_minutes"
		}

		public init(from decoder: any Decoder) throws {
			let c = try decoder.container(keyedBy: CodingKeys.self)
			sendCap = try c.decodeIfPresent(Int.self, forKey: .sendCap)
			cancelWindowMinutes = try c.decodeIfPresent(Int.self, forKey: .cancelWindowMinutes)
			// The server sends a number of kr, the word "none", or null.
			if let n = try? c.decodeIfPresent(Int.self, forKey: .spendCap) {
				spendCap = .kr(n)
			} else if let word = try? c.decodeIfPresent(String.self, forKey: .spendCap), word == "none" {
				spendCap = SpendCapChoice.noCap
			} else {
				spendCap = nil
			}
		}
	}

	/// A call that waits to go out, or went back to a person.
	public struct Waiting: Decodable, Equatable, Sendable, Identifiable {
		public var id: String
		public var kind: String
		public var toolName: String?
		public var statusLine: String
		public var canCancel: Bool
		/// Why a call went back to a person. Set only for a returned call.
		public var askCause: String?

		public init(
			id: String, kind: String, toolName: String? = nil, statusLine: String,
			canCancel: Bool = false, askCause: String? = nil
		) {
			self.id = id
			self.kind = kind
			self.toolName = toolName
			self.statusLine = statusLine
			self.canCancel = canCancel
			self.askCause = askCause
		}

		enum CodingKeys: String, CodingKey {
			case id, kind
			case toolName = "tool_name"
			case statusLine = "status_line"
			case canCancel = "cancel"
			case askCause = "ask_cause"
		}

		/// "send email": the tool name, or the kind when the server holds no tool name, as words.
		public var title: String { AgentActivityToday.plain(toolName ?? kind) }
	}

	public var agentId: String
	public var paused: Bool
	public var counts: [Count]
	public var spend: Spend
	public var cancelWindowMinutes: Int
	public var set: SetLimits
	public var waiting: [Waiting]

	public init(
		agentId: String, paused: Bool = false, counts: [Count] = [],
		spend: Spend = Spend(usedKr: 0), cancelWindowMinutes: Int = 15,
		set: SetLimits = SetLimits(), waiting: [Waiting] = []
	) {
		self.agentId = agentId
		self.paused = paused
		self.counts = counts
		self.spend = spend
		self.cancelWindowMinutes = cancelWindowMinutes
		self.set = set
		self.waiting = waiting
	}

	enum CodingKeys: String, CodingKey {
		case paused, counts, spend, set, waiting
		case agentId = "agent_id"
		case cancelWindowMinutes = "cancel_window_minutes"
	}

	/// Nothing counted, nothing spent and nothing waiting: the page says so in one line.
	public var isQuiet: Bool { counts.isEmpty && waiting.isEmpty && spend.usedKr == 0 }

	/// "A call waits 15 minutes before it goes out."
	public var windowSentence: String {
		"A call waits \(AgentLimitChoices.minutes(cancelWindowMinutes)) before it goes out."
	}

	static func plain(_ text: String) -> String { text.replacingOccurrences(of: "_", with: " ") }

	static func countText(used: Int, limit: Int?) -> String {
		guard let limit else { return "\(used) today" }
		return "\(used) of \(limit)"
	}
}

/// The limits a person picked in the dialog. Every field is sent: nil puts the field back to the
/// workspace default, as on the web.
public struct AgentLimitsDraft: Equatable, Sendable {
	public var sendCap: Int?
	public var spendCap: SpendCapChoice?
	public var cancelWindowMinutes: Int?

	public init(sendCap: Int? = nil, spendCap: SpendCapChoice? = nil, cancelWindowMinutes: Int? = nil) {
		self.sendCap = sendCap
		self.spendCap = spendCap
		self.cancelWindowMinutes = cancelWindowMinutes
	}

	/// The dialog opens on what a person set before.
	public init(_ set: AgentActivityToday.SetLimits) {
		self.init(
			sendCap: set.sendCap, spendCap: set.spendCap, cancelWindowMinutes: set.cancelWindowMinutes)
	}

	/// The request body: a number, the word "none", or null for each of the three fields.
	public var body: [String: Any] {
		let spend: Any
		switch spendCap {
		case .kr(let n): spend = n
		case .noCap: spend = "none"
		case nil: spend = NSNull()
		}
		return [
			"send_cap": sendCap ?? NSNull(),
			"spend_cap": spend,
			"cancel_window_minutes": cancelWindowMinutes ?? NSNull(),
		]
	}
}
