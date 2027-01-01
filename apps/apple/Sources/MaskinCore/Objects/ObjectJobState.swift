import Foundation

/// The Now card: what happens next on a job, who does it and when (`next_step` on
/// `GET /api/objects/{id}`). Only an open or a blocked step is kept; a finished one is nil.
public struct ObjectNextStep: Sendable, Equatable, Hashable, Codable {
	public var action: String
	/// The actor who does it; resolve to a name, never show.
	public var ownerId: String?
	public var dueAt: Date?
	public var isBlocked: Bool
	public var blockedOnObjectId: String?
	public var blockedOnActorId: String?
	/// Waiting on a decision card rather than on a named item or person.
	public var blockedOnDecision: Bool
	public var blockedReason: String?

	public init(
		action: String, ownerId: String? = nil, dueAt: Date? = nil, isBlocked: Bool = false,
		blockedOnObjectId: String? = nil, blockedOnActorId: String? = nil, blockedOnDecision: Bool = false,
		blockedReason: String? = nil
	) {
		self.action = action
		self.ownerId = ownerId
		self.dueAt = dueAt
		self.isBlocked = isBlocked
		self.blockedOnObjectId = blockedOnObjectId
		self.blockedOnActorId = blockedOnActorId
		self.blockedOnDecision = blockedOnDecision
		self.blockedReason = blockedReason
	}

	/// An open step past its due time. A blocked step waits on something named, so it is never overdue.
	public func isOverdue(now: Date) -> Bool {
		guard !isBlocked, let dueAt else { return false }
		return dueAt < now
	}
}

/// The list of things that will be true when the job is done (`done_when`): how many already are.
public struct ObjectDoneWhen: Sendable, Equatable, Hashable, Codable {
	public var isApproved: Bool
	public var trueCount: Int
	public var total: Int
	/// One entry per line, `true` for each line that holds: the segments of the bar.
	public var lineStates: [Bool]

	public init(isApproved: Bool, trueCount: Int, total: Int, lineStates: [Bool] = []) {
		self.isApproved = isApproved
		self.trueCount = trueCount
		self.total = total
		self.lineStates = lineStates
	}
}

/// A person's yes to keep going on a job without asking for each step (`go_ahead`).
public struct ObjectGoAhead: Sendable, Equatable, Hashable, Codable {
	public var grantedByName: String
	public var grantedAt: Date?

	public init(grantedByName: String, grantedAt: Date? = nil) {
		self.grantedByName = grantedByName
		self.grantedAt = grantedAt
	}
}

/// Wording for the top of an item page. The words are the web app's, character for character.
public enum ObjectJobCopy {
	/// "Done when: 3 of 6 true", or "Done when: waiting for your approval, 6 lines" before approval.
	public static func doneWhenTitle(_ doneWhen: ObjectDoneWhen) -> String {
		doneWhen.isApproved
			? "Done when: \(doneWhen.trueCount) of \(doneWhen.total) true"
			: "Done when: waiting for your approval, \(doneWhen.total) lines"
	}

	/// "Blocked, waiting on <who>: <reason>". `waitingOn` is the resolved name; a missing one falls
	/// back to the web's words.
	public static func blockedLine(_ step: ObjectNextStep, waitingOn: String?) -> String? {
		guard step.isBlocked else { return nil }
		let who: String =
			if step.blockedOnObjectId != nil { waitingOn ?? "another item" }
			else if step.blockedOnActorId != nil { waitingOn ?? "an answer" }
			else if step.blockedOnDecision { "a decision" }
			else { "" }
		var line = "Blocked, waiting on \(who)"
		if let reason = step.blockedReason, !reason.isEmpty { line += ": \(reason)" }
		return line
	}

	/// "Due Mon 5 Jan, 14:30" or "Overdue · Mon 5 Jan, 14:30", in Copenhagen time as on web. Nil without a due time.
	public static func dueText(_ step: ObjectNextStep, now: Date) -> String? {
		guard let dueAt = step.dueAt else { return nil }
		let formatter = DateFormatter()
		formatter.locale = Locale(identifier: "en_GB")
		formatter.timeZone = TimeZone(identifier: "Europe/Copenhagen")
		formatter.dateFormat = "EEE d MMM, HH:mm"
		let date = formatter.string(from: dueAt)
		return step.isOverdue(now: now) ? "Overdue · \(date)" : "Due \(date)"
	}

	/// "Running · 2m" on the chip; just "Running" before the session has a start time.
	public static func runningLabel(since start: Date?, now: Date) -> String {
		guard let time = runningTime(since: start, now: now) else { return "Running" }
		return "Running · \(time)"
	}

	/// The Running chip's time: seconds inside the first minute, then whole minutes, then "1h 5m".
	public static func runningTime(since start: Date?, now: Date) -> String? {
		guard let start else { return nil }
		let minutes = max(0, Int(now.timeIntervalSince(start))) / 60
		if minutes < 1 { return "\(max(0, Int(now.timeIntervalSince(start))))s" }
		if minutes < 60 { return "\(minutes)m" }
		return "\(minutes / 60)h \(minutes % 60)m"
	}
}
