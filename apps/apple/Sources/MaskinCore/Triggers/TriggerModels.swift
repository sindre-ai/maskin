import Foundation

/// A rule that fires an agent: on a schedule (cron), on a workspace event, or once (reminder).
public struct Trigger: Identifiable, Equatable, Sendable, Codable {
	public enum Kind: String, Sendable, Equatable, Codable {
		case cron, event, reminder, other

		public init(wire: String) { self = Kind(rawValue: wire) ?? .other }

		public var label: String {
			switch self {
			case .cron: L10n.tr("Schedule")
			case .event: L10n.tr("Event")
			case .reminder: L10n.tr("Reminder")
			case .other: L10n.tr("Trigger")
			}
		}

		public var symbol: String {
			switch self {
			case .cron: "clock"
			case .event: "bolt"
			case .reminder: "bell"
			case .other: "bolt"
			}
		}
	}

	public var id: String
	public var name: String
	public var kind: Kind
	public var config: JSONValue
	public var actionPrompt: String
	public var targetActorID: String
	public var enabled: Bool
	public var createdAt: Date?
	public var updatedAt: Date?

	public init(
		id: String, name: String, kind: Kind, config: JSONValue = .object([:]),
		actionPrompt: String = "", targetActorID: String = "", enabled: Bool = true,
		createdAt: Date? = nil, updatedAt: Date? = nil
	) {
		self.id = id
		self.name = name
		self.kind = kind
		self.config = config
		self.actionPrompt = actionPrompt
		self.targetActorID = targetActorID
		self.enabled = enabled
		self.createdAt = createdAt
		self.updatedAt = updatedAt
	}

	/// "Runs every day at 09:00" (Copenhagen time) / "When bet changes from any to done".
	public var summary: String { TriggerDescriber.describe(kind: kind, config: config) }

	/// The editable schedule of a cron trigger; `nil` for other kinds or an expression outside the
	/// shapes the app models (those stay read-only so a save never rewrites them).
	public var schedule: CronSchedule? {
		guard kind == .cron, let expression = config["expression"]?.stringValue else { return nil }
		return CronSchedule(expression: expression)
	}

	public var cronExpression: String? {
		kind == .cron ? config["expression"]?.stringValue : nil
	}
}

/// While the runner is skipping a trigger's ticks and events after repeated failures: until when,
/// how many failures led to it, and why. Only sent by a server that knows about backoff.
public struct TriggerBackoff: Equatable, Sendable {
	public var until: Date
	public var failureCount: Int
	public var reason: String?

	public init(until: Date, failureCount: Int = 0, reason: String? = nil) {
		self.until = until
		self.failureCount = failureCount
		self.reason = reason
	}

	/// A window that has ended no longer holds the trigger back.
	public func isActive(at now: Date = Date()) -> Bool { until > now }
}

/// Human-readable trigger summaries — a port of `describeTrigger` in the web app.
public enum TriggerDescriber {
	public static func describe(kind: Trigger.Kind, config: JSONValue, now: Date = Date()) -> String {
		switch kind {
		case .event:
			let entity = config["entity_type"]?.stringValue ?? "object"
			let action = config["action"]?.stringValue ?? "modified"
			if action == "status_changed" {
				let (from, to) = statusTransition(config)
				return L10n.tr(
					"When {{entity}} changes from {{from}} to {{to}}",
					[
						"entity": L10n.tr(entity), "from": from == anyStatus ? L10n.tr("any") : L10n.tr(readable(from)),
						"to": to == anyStatus ? L10n.tr("any") : L10n.tr(readable(to)),
					])
			}
			return L10n.tr("When {{entity}} is {{action}}", ["entity": L10n.tr(entity), "action": L10n.tr(readable(action))])
		case .cron:
			if let expression = config["expression"]?.stringValue, !expression.isEmpty {
				return L10n.tr("Runs {{schedule}}", ["schedule": CronSchedule.describe(expression, now: now)])
			}
			return L10n.tr("Runs on a schedule")
		case .reminder:
			if let at = AutomationDates.parse(config["scheduled_at"]?.stringValue) {
				return L10n.tr("Fires on {{when}}", ["when": CronSchedule.copenhagenDateTime(at, now: now)])
			}
			return L10n.tr("One-time reminder")
		case .other:
			return L10n.tr("Custom trigger")
		}
	}

	static let anyStatus = "__any__"

	/// `from_status` / `to_status`, falling back to a `filter.status` value like the web form.
	static func statusTransition(_ config: JSONValue) -> (from: String, to: String) {
		let from = config["from_status"]?.stringValue ?? anyStatus
		if let to = config["to_status"]?.stringValue { return (from, to) }
		if let status = config["filter"]?["status"] {
			if let s = status.stringValue { return (from, s) }
			if case .array(let items) = status {
				let names = items.compactMap(\.stringValue)
				if !names.isEmpty, names.count == items.count { return (from, names.joined(separator: L10n.tr(" or "))) }
			}
		}
		return (from, anyStatus)
	}

	private static func readable(_ value: String) -> String {
		value.replacingOccurrences(of: "_", with: " ")
	}
}

/// What starts a new trigger: a schedule, or something that happens in the workspace.
public enum TriggerWhenKind: String, CaseIterable, Identifiable, Equatable, Sendable {
	case schedule, event

	public var id: String { rawValue }
	public var label: String { self == .schedule ? L10n.tr("Schedule") : L10n.tr("Event") }
}

/// A workspace event a trigger can listen for, named in plain words. The wire form is the
/// `entity_type` + `action` pair the server matches on.
public struct TriggerEventRule: Equatable, Hashable, Identifiable, Sendable {
	public var entityType: String
	public var action: String

	public init(entityType: String, action: String) {
		self.entityType = entityType
		self.action = action
	}

	public var id: String { "\(entityType).\(action)" }

	/// "Task created", "Bet status changed".
	public var plainName: String {
		let entity = L10n.tr(entityType)
		let noun = entity.prefix(1).uppercased() + entity.dropFirst()
		return "\(noun) \(L10n.tr(action.replacingOccurrences(of: "_", with: " ")))"
	}

	/// The events the app offers: the three built-in object types and what can happen to them.
	/// Workspace-defined object types are set up on the web.
	public static let options: [TriggerEventRule] = ["insight", "bet", "task"].flatMap { type in
		["created", "updated", "status_changed"].map { TriggerEventRule(entityType: type, action: $0) }
	}
}

/// Fields for creating a trigger: When (a schedule or an event) and Then (an agent and what it
/// should do). Reminders are created on the web.
public struct TriggerDraft: Equatable, Sendable {
	public var name = ""
	public var actionPrompt = ""
	public var targetActorID: String?
	public var whenKind: TriggerWhenKind = .schedule
	public var schedule = CronSchedule()
	public var event: TriggerEventRule?

	public init() {}

	public var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
	public var trimmedPrompt: String { actionPrompt.trimmingCharacters(in: .whitespacesAndNewlines) }

	/// When is set: a schedule always is; an event only once one is picked.
	public var hasWhen: Bool { whenKind == .schedule || event != nil }
	/// Then is set: an agent and something for it to do.
	public var hasThen: Bool { targetActorID != nil && !trimmedPrompt.isEmpty }

	public var isValid: Bool { hasWhen && hasThen }

	/// The name sent to the server: what the person typed, else the When in words.
	public var resolvedName: String {
		if !trimmedName.isEmpty { return trimmedName }
		switch whenKind {
		case .schedule: return schedule.summary.prefix(1).uppercased() + schedule.summary.dropFirst()
		case .event: return event?.plainName ?? L10n.tr("Event trigger")
		}
	}

	/// The rule as one sentence, "Runs every day at 9:00 AM, run Strategist." Nil until both halves
	/// are set, so the sheet never reads back half a rule.
	public func readBack(agentName: String?) -> String? {
		guard hasWhen, let agentName, !agentName.isEmpty else { return nil }
		switch whenKind {
		case .schedule:
			return L10n.tr(
				"Every time the schedule fires ({{schedule}}), run {{agent}}.",
				["schedule": schedule.summary, "agent": agentName])
		case .event:
			return L10n.tr(
				"When {{event}}, run {{agent}}.", ["event": event?.plainName.lowercased() ?? "", "agent": agentName])
		}
	}

	/// A stable fingerprint of the When, so a retried create reuses its idempotency key.
	public var whenFingerprint: String {
		switch whenKind {
		case .schedule: return "cron:\(schedule.expression)"
		case .event: return "event:\(event?.id ?? "-")"
		}
	}
}

/// One past run of a trigger, from the session it started.
public struct TriggerRun: Identifiable, Equatable, Sendable {
	public enum Outcome: Equatable, Sendable { case ok, failed, running }

	public var id: String
	public var outcome: Outcome
	public var at: Date?

	public init(id: String, outcome: Outcome, at: Date? = nil) {
		self.id = id
		self.outcome = outcome
		self.at = at
	}

	/// Maps a session status to what the detail shows as a tick, a cross or a dot.
	public static func outcome(forStatus status: String) -> Outcome {
		switch status {
		case "completed": .ok
		case "failed", "timeout": .failed
		default: .running
		}
	}
}

/// What changed on an existing trigger. `nil` fields are left alone on the server.
public struct TriggerPatch: Equatable, Sendable {
	public var name: String?
	public var actionPrompt: String?
	public var targetActorID: String?
	public var enabled: Bool?
	/// A full replacement config; only ever set together with the trigger's own type.
	public var config: JSONValue?
	public var kind: Trigger.Kind?

	public init(
		name: String? = nil, actionPrompt: String? = nil, targetActorID: String? = nil,
		enabled: Bool? = nil, config: JSONValue? = nil, kind: Trigger.Kind? = nil
	) {
		self.name = name
		self.actionPrompt = actionPrompt
		self.targetActorID = targetActorID
		self.enabled = enabled
		self.config = config
		self.kind = kind
	}

	public var isEmpty: Bool {
		name == nil && actionPrompt == nil && targetActorID == nil && enabled == nil && config == nil
	}
}

/// The editable copy of a trigger on the detail screen.
public struct TriggerEdit: Equatable, Sendable {
	public var name: String
	public var actionPrompt: String
	public var targetActorID: String
	/// `nil` unless the trigger is a cron trigger with an expression the app can edit.
	public var schedule: CronSchedule?

	public init(_ trigger: Trigger) {
		name = trigger.name
		actionPrompt = trigger.actionPrompt
		targetActorID = trigger.targetActorID
		schedule = trigger.schedule
	}

	public var isValid: Bool {
		!name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
			&& !actionPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
			&& !targetActorID.isEmpty
	}

	/// The minimal patch that turns `trigger` into this edit; empty when nothing changed.
	public func patch(from trigger: Trigger) -> TriggerPatch {
		var patch = TriggerPatch()
		let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
		if trimmedName != trigger.name { patch.name = trimmedName }
		let trimmedPrompt = actionPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
		if trimmedPrompt != trigger.actionPrompt { patch.actionPrompt = trimmedPrompt }
		if targetActorID != trigger.targetActorID { patch.targetActorID = targetActorID }
		if let schedule, schedule != trigger.schedule, case .object(var config) = trigger.config {
			// Keep the rest of the cron config (a `scope` filter) when only the schedule moves.
			config["expression"] = .string(schedule.expression)
			patch.config = .object(config)
			patch.kind = .cron
		}
		return patch
	}
}

/// One line of an event trigger's filters, in plain words: `label`, `value`.
public struct TriggerFilterRow: Identifiable, Equatable, Sendable {
	public var label: String
	public var value: String
	public var id: String { label }
	public init(label: String, value: String) {
		self.label = label
		self.value = value
	}
}

extension TriggerDescriber {
	/// The filters on an event trigger as read-only rows. People resolve through `name`; an id that
	/// can't be resolved reads "Someone specific", and a provider list (Slack channels) shows only
	/// its size, so no raw id ever reaches the screen.
	public static func filters(config: JSONValue, name: (String) -> String? = { _ in nil }) -> [TriggerFilterRow] {
		var rows: [TriggerFilterRow] = []
		// The status change is already the When sentence; it is not repeated as a filter.
		if case .object(let filter)? = config["filter"] {
			for key in filter.keys.sorted() where key != "status" {
				guard let value = filter[key] else { continue }
				switch key {
				case "on_target_type":
					if let type = value.stringValue {
						rows.append(TriggerFilterRow(label: L10n.tr("On items of type"), value: type.prefix(1).uppercased() + type.dropFirst()))
					}
				case "actorId":
					if let id = value.stringValue {
						rows.append(TriggerFilterRow(label: L10n.tr("From"), value: name(id) ?? L10n.tr("Someone specific")))
					}
				case "attention":
					if case .number(let n) = value { rows.append(TriggerFilterRow(label: L10n.tr("Attention"), value: L10n.tr("level {{level}}", ["level": String(Int(n))]))) }
				case "parentEventId":
					break
				default:
					if case .array(let items) = value, !items.isEmpty {
						rows.append(TriggerFilterRow(label: key.replacingOccurrences(of: "_", with: " ").capitalized, value: L10n.tr("{{count}} selected", ["count": String(items.count)])))
					}
				}
			}
		}
		if case .array(let conditions)? = config["conditions"] {
			for condition in conditions {
				guard let field = condition["field"]?.stringValue, let value = condition["value"]?.stringValue else { continue }
				if field == "mentions" {
					rows.append(TriggerFilterRow(label: L10n.tr("Mentions"), value: name(value) ?? L10n.tr("Someone specific")))
				} else if !["channel", "user", "team", "id"].contains(where: { field.lowercased().contains($0) }) {
					rows.append(TriggerFilterRow(
						label: L10n.tr("{{field}} contains", ["field": field.replacingOccurrences(of: "_", with: " ").capitalized]), value: value))
				}
			}
		}
		return rows
	}
}
