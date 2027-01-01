import Foundation

/// What an agent is doing and what waits behind it: the Now block and the queue on its overview.
///
/// The runs that are queued or working come from the active-sessions request, which is bounded by
/// the number of live runs and never cut off by history. The history list only lends the fields the
/// active request does not carry (the prompt, when the run was made, its last step and the item it
/// is for).
public struct AgentWorkload: Equatable, Sendable {
	/// Runs doing work now, longest running first.
	public var working: [AgentSession]
	/// Runs waiting for a slot or a machine, oldest first.
	public var queued: [AgentSession]
	/// Runs that stopped to ask a person something.
	public var waiting: [AgentSession]

	/// How many queued runs the overview lists before "Show all".
	public static let queuePreviewCount = 3

	public init(active: [AgentSession], history: [AgentSession] = []) {
		let known = Dictionary(history.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
		let live = active.map { Self.merged($0, with: known[$0.id]) }
		working = live.filter(\.isWorkingNow).sorted { Self.before($0.startedAt ?? $0.createdAt, $1.startedAt ?? $1.createdAt) }
		queued = live.filter(\.isQueued).sorted { Self.before($0.createdAt, $1.createdAt) }
		waiting = history.filter(\.isWaitingOnPerson)
	}

	/// The same list, with no runs at all.
	public static let empty = AgentWorkload(active: [])

	/// Oldest first; a run with no time sorts last.
	private static func before(_ a: Date?, _ b: Date?) -> Bool {
		switch (a, b) {
		case (let a?, let b?): a < b
		case (_?, nil): true
		default: false
		}
	}

	/// The active row, with what the history row knows filled in where the active row has none.
	static func merged(_ row: AgentSession, with detail: AgentSession?) -> AgentSession {
		guard let detail else { return row }
		var out = row
		if out.prompt.isEmpty { out.prompt = detail.prompt }
		out.createdAt = out.createdAt ?? detail.createdAt
		out.startedAt = out.startedAt ?? detail.startedAt
		out.lastStepAt = out.lastStepAt ?? detail.lastStepAt
		out.initiatedFromObjectID = out.initiatedFromObjectID ?? detail.initiatedFromObjectID
		out.triggerID = out.triggerID ?? detail.triggerID
		out.interactive = out.interactive || detail.interactive
		return out
	}

	public var isEmpty: Bool { working.isEmpty && queued.isEmpty && waiting.isEmpty }
	public var queueCount: Int { queued.count }
	public var queuePreview: [AgentSession] { Array(queued.prefix(Self.queuePreviewCount)) }

	/// The items these runs are for, so the screen can look their names up once.
	public var itemIDs: [String] {
		var seen = Set<String>()
		return (working + waiting + queued).compactMap(\.initiatedFromObjectID).filter { seen.insert($0).inserted }
	}

	/// "3 queued · oldest 6m", or "Nothing queued".
	public func queueLine(now: Date = Date()) -> String {
		guard let oldest = queued.first else { return L10n.tr("Nothing queued") }
		var line = L10n.tr("{{count}} queued", ["count": String(queued.count)])
		if let made = oldest.createdAt {
			line += " · " + L10n.tr("oldest {{age}}", ["age": AgentDuration.short(now.timeIntervalSince(made))])
		}
		return line
	}
}

extension AgentSession {
	/// The muted line under a run in the Now block: "Running for 14m · last step 40s ago". A part
	/// the server did not give is left out, never guessed.
	public func nowLine(now: Date = Date()) -> String {
		var parts: [String] = []
		if isWaitingOnPerson {
			parts.append(L10n.tr("Waiting for an answer"))
		} else if isQueued {
			if let made = createdAt {
				parts.append(L10n.tr("Queued {{age}} ago", ["age": AgentDuration.short(now.timeIntervalSince(made))]))
			}
		} else if let started = startedAt ?? createdAt {
			parts.append(L10n.tr("Running for {{duration}}", ["duration": AgentDuration.short(now.timeIntervalSince(started))]))
		}
		if let step = lastStepAt, !isQueued {
			parts.append(L10n.tr("last step {{age}} ago", ["age": AgentDuration.short(now.timeIntervalSince(step))]))
		}
		return parts.joined(separator: " · ")
	}
}

/// What the status word under an agent's name says. One map for every screen, so a queued run is
/// never read as working.
public enum AgentDisplayState: Equatable, Sendable {
	case working, queued, waitingOnYou, idle, disabled, failed

	public var label: String {
		switch self {
		case .working: L10n.tr("Working")
		case .queued: L10n.tr("Queued")
		case .waitingOnYou: L10n.tr("Waiting on you")
		case .idle: L10n.tr("Idle")
		case .disabled: L10n.tr("Disabled")
		case .failed: L10n.tr("Failed")
		}
	}

	public init(status: AgentStatus, workload: AgentWorkload) {
		if status == .paused {
			self = .disabled
		} else if !workload.working.isEmpty || (status == .running && workload.queued.isEmpty) {
			self = .working
		} else if !workload.waiting.isEmpty {
			self = .waitingOnYou
		} else if !workload.queued.isEmpty {
			self = .queued
		} else {
			self = status == .failed ? .failed : .idle
		}
	}
}
