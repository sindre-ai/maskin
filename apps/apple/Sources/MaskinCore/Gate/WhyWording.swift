import Foundation

/// The words of the Why page. The web page uses the same words (`why-labels.ts`).
public enum WhyWording {
	/// What any link the records do not hold reads: never an empty field.
	public static var notRecorded: String { L10n.tr("Not recorded") }

	public static func outcome(_ outcome: GateOutcome) -> String {
		switch outcome {
		case .allow: L10n.tr("Went ahead")
		case .check: L10n.tr("Went ahead after the check")
		case .ask: L10n.tr("Asked a person")
		case .refuse: L10n.tr("Refused")
		}
	}

	/// Unknown is its own value and never reads as a person.
	public static func initiator(_ initiator: GateInitiator) -> String {
		switch initiator {
		case .person: L10n.tr("A person")
		case .routine: L10n.tr("A routine")
		case .agent: L10n.tr("Another agent")
		case .unknown: L10n.tr("Unknown (not a person)")
		}
	}

	public static func control(_ control: GateReplayControl) -> String {
		switch control {
		case .level: L10n.tr("Access level")
		case .row: L10n.tr("Rule")
		case .floor: L10n.tr("Fixed rule")
		case .ownWork: L10n.tr("Own work")
		case .initiator: L10n.tr("What started it")
		case .checker: L10n.tr("Check")
		case .window: L10n.tr("Wait window")
		}
	}

	private static let ruleLabels: [String: String] = [
		"read": "The tool group is on Read",
		"floor": "A fixed rule",
		"own_work": "Own work, not yet sent",
		"direct_call": "A rule that only works on a saved draft",
		"row": "A rule row",
		"level": "The access level",
		"unplaced": "The tool is in no group",
		"no_rule": "No rule permits it",
		"not_a_write": "The action only reads",
	]

	private static let tierLabels: [String: String] = [
		"ask": "Ask", "check_then_do": "Check then do", "do_and_tell": "Do and tell",
	]

	private static let floorLabels: [String: String] = [
		"booking": "Booking an accounting entry",
		"paying": "Paying",
		"invoice_send": "Sending an invoice",
		"first_contact": "First contact",
		"price": "Price",
		"permanent_delete": "Permanent delete",
		"access_change": "Changes to access or credentials",
		"finance_write": "A finance write not on the draft-only list",
	]

	private static let checkLabels: [String: String] = [
		"passed": "Passed", "failed": "Failed", "not_run": "Not run",
	]

	private static let shadowLabels: [String: String] = [
		"pass": "The checker would have passed it",
		"block": "The checker would have stopped it",
		"unknown": "The checker did not look (daily limit reached)",
	]

	private static let doneLabels: [String: String] = [
		"unverified": "unverified",
		"reported": "reported by the agent",
		"confirmed": "confirmed by the tool",
		"verified": "verified by a check",
	]

	public static func rule(_ rule: GateRuleRef) -> String {
		let base = ruleLabels[rule.rule].map { L10n.tr($0) } ?? rule.rule
		if let floor = rule.floorId, let label = floorLabels[floor] { return "\(base): \(L10n.tr(label))" }
		if let tier = rule.tier, let label = tierLabels[tier] { return "\(base): \(L10n.tr(label))" }
		return base
	}

	public static func check(_ result: String) -> String { checkLabels[result].map { L10n.tr($0) } ?? result }
	public static func shadow(_ verdict: String) -> String { shadowLabels[verdict].map { L10n.tr($0) } ?? verdict }
	public static func done(_ level: String) -> String { doneLabels[level].map { L10n.tr($0) } ?? level }

	/// A Replay cell in plain words. Initiator and floor values arrive as codes.
	public static func replayValue(_ control: GateReplayControl, _ value: String) -> String {
		if value == "not recorded" { return notRecorded }
		switch control {
		case .initiator: return GateInitiator(rawValue: value).map(initiator) ?? value
		case .floor: return floorLabels[value].map { L10n.tr($0) } ?? value
		case .checker: return checkLabels[value].map { L10n.tr($0) } ?? value
		default: return value
		}
	}

	/// An ISO timestamp as a short local date and time, or "Not recorded".
	public static func time(_ iso: String?) -> String {
		guard let iso, let date = parse(iso) else { return notRecorded }
		return UIFormat.date(date, date: .abbreviated, time: .shortened)
	}

	private static func parse(_ iso: String) -> Date? {
		let withFraction = ISO8601DateFormatter()
		withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
		if let date = withFraction.date(from: iso) { return date }
		return ISO8601DateFormatter().date(from: iso)
	}

	/// One row of the chain: a recorded link's text, or "Not recorded".
	public static func linked<Value>(_ link: GateLinked<Value>, _ describe: (Value) -> String?) -> String {
		guard let value = link.value, let words = describe(value), !words.isEmpty else { return notRecorded }
		return words
	}

	/// The labelled rows of one decision, in the order the page shows them. Shared with the
	/// web page by wording, not by code.
	public static func chainRows(_ d: GateDecision) -> [WhyRow] {
		let started = initiator(d.initiator) + (d.startedBy.value.map { ", \(time($0.at))" } ?? "")
		let model = linked(d.model) { m in [m.provider, m.model].compactMap { $0 }.joined(separator: " ") }
		return [
			WhyRow(label: L10n.tr("What started it"), value: started),
			WhyRow(label: L10n.tr("Agent"), value: linked(d.agent) { $0.name }),
			WhyRow(label: L10n.tr("Session"), value: d.session.value == nil ? notRecorded : L10n.tr("Recorded")),
			WhyRow(label: L10n.tr("Model"), value: model),
			WhyRow(label: L10n.tr("Rule"), value: linked(d.rule) { rule($0) }),
			WhyRow(label: L10n.tr("Checks"), value: linked(d.check) { check($0.result) }),
			WhyRow(label: L10n.tr("Who decided"), value: linked(d.decidedBy) { _ in L10n.tr("The gate") }),
			WhyRow(label: L10n.tr("Checker's view"), value: linked(d.shadow) { shadow($0) }),
			WhyRow(label: L10n.tr("Result"), value: linked(d.result) { "\($0.outcome), \(done($0.done))" }),
		]
	}
}

/// One labelled line of the chain.
public struct WhyRow: Sendable, Equatable, Identifiable {
	public var label: String
	public var value: String
	public var id: String { label }
}
