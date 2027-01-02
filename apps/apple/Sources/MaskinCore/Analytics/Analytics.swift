import Foundation
import Observation

/// A property value an event may carry. Only these four shapes exist, so a name, an address or a
/// message cannot ride along as an object.
public enum AnalyticsValue: Sendable, Equatable, ExpressibleByStringLiteral,
	ExpressibleByIntegerLiteral, ExpressibleByBooleanLiteral
{
	case string(String)
	case int(Int)
	case bool(Bool)

	public init(stringLiteral value: String) { self = .string(value) }
	public init(integerLiteral value: Int) { self = .int(value) }
	public init(booleanLiteral value: Bool) { self = .bool(value) }
}

extension AnalyticsValue: Codable {
	public init(from decoder: any Decoder) throws {
		let container = try decoder.singleValueContainer()
		if let flag = try? container.decode(Bool.self) {
			self = .bool(flag)
		} else if let number = try? container.decode(Int.self) {
			self = .int(number)
		} else {
			self = .string(try container.decode(String.self))
		}
	}

	public func encode(to encoder: any Encoder) throws {
		var container = encoder.singleValueContainer()
		switch self {
		case .string(let value): try container.encode(value)
		case .int(let value): try container.encode(value)
		case .bool(let value): try container.encode(value)
		}
	}
}

public typealias AnalyticsProperties = [String: AnalyticsValue]

/// The first-launch steps the phone reports, as `flow_step` events on the flow `iphone_first_launch`
/// (the web's shared step list in `packages/shared/src/analytics-flows.ts`). Each is sent once per
/// person, the first time it happens. The names must stay in that list: the server refuses a step
/// that is not in it.
public enum FirstLaunchStep: String, Sendable, CaseIterable {
	case pushPermissionShown = "push_permission_shown"
	case firstContent = "first_content"
	case chatSent = "chat_sent"
	case replyReceived = "reply_received"
	case computerViewOpened = "computer_view_opened"
}

/// Which app an event comes from. The server stamps the surface itself from the route the batch
/// arrives on: the phone posts to `/api/telemetry/client`, the watch to `/api/telemetry/watch`.
public enum AnalyticsSurface: String, Sendable, Equatable {
	case iphone
	case watch

	/// The path of the server route for this surface.
	var route: String {
		switch self {
		case .iphone: "api/telemetry/client"
		case .watch: "api/telemetry/watch"
		}
	}
}

/// Whether the person has agreed to share product usage from this phone. Nothing is sent while it
/// is `undecided` or `denied`.
public enum AnalyticsConsent: String, Sendable, Equatable {
	case undecided, granted, denied
}

/// Where events go. The real one queues them and posts them to the server route
/// (`ServerRouteSink`, which applies the workspace's privacy settings); tests record calls instead.
/// `Analytics` only calls a sink once the person has agreed, and calls `stop()` when they take it back.
@MainActor
public protocol AnalyticsSink: AnyObject {
	/// Starts sending. Called after consent, and again on later launches. Safe to repeat.
	func start()
	func identify(_ distinctId: String)
	func group(type: String, key: String)
	func capture(_ event: String, properties: AnalyticsProperties)
	/// Forgets the identified person (sign-out).
	func reset()
	/// Consent taken back: stop sending and forget the person.
	func stop()
	/// Sends what is waiting, if the sink holds events back. Called when the app goes to the
	/// background or someone signs in.
	func flush()
	/// A workspace turned usage sharing off: forget the events waiting for it.
	func discardQueued(workspaceId: String)
}

extension AnalyticsSink {
	public func flush() {}
	public func discardQueued(workspaceId: String) {}
}

/// Small key-value store for the consent answer and the once-only events.
public protocol AnalyticsStorage: Sendable {
	func value(for key: String) -> String?
	func set(_ value: String?, for key: String)
}

public final class InMemoryAnalyticsStorage: AnalyticsStorage, @unchecked Sendable {
	private let lock = NSLock()
	private var values: [String: String] = [:]
	public init() {}
	public func value(for key: String) -> String? { lock.withLock { values[key] } }
	public func set(_ value: String?, for key: String) { lock.withLock { values[key] = value } }
}

public struct UserDefaultsAnalyticsStorage: AnalyticsStorage, @unchecked Sendable {
	private let defaults: UserDefaults
	public init(defaults: UserDefaults = .standard) { self.defaults = defaults }
	public func value(for key: String) -> String? { defaults.string(forKey: key) }
	public func set(_ value: String?, for key: String) {
		if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
	}
}

/// Product analytics for the phone, with the same event and property names as the web app (see
/// `AnalyticsFeatureArea` and `packages/shared/src/analytics-feature-area.ts`).
///
/// The rules this type enforces, so call sites cannot get them wrong:
/// - Nothing reaches the sink until the person has agreed (`consent == .granted`).
/// - The person is identified by the stable actor id only. No name, no email.
/// - Every event carries `workspace_id`, `actor_id`, `actor_type` and `surface` (`iphone`), plus
///   `feature_area` when the event has one.
/// - Property keys that usually hold names or text are dropped. Callers pass ids and short labels.
///
/// - Nothing is sent for a workspace that has usage sharing off (`WorkspaceSummary.shareUsage`),
///   the same setting the server applies. Anonymise is applied by the server.
///
/// `shared` is inert until `configure(sink:)` runs, which only happens in release builds on iPhone.
/// Without a sink every call is a no-op.
@MainActor
@Observable
public final class Analytics {
	public static let shared = Analytics()

	public private(set) var consent: AnalyticsConsent = .undecided

	@ObservationIgnored private var sink: (any AnalyticsSink)?
	@ObservationIgnored private var storage: any AnalyticsStorage = InMemoryAnalyticsStorage()
	@ObservationIgnored private var clock: @Sendable () -> Date = { Date() }
	@ObservationIgnored private var actorId: String?
	@ObservationIgnored private var workspaceId: String?
	@ObservationIgnored private var identifiedActorId: String?
	@ObservationIgnored private var groupedWorkspaceId: String?
	/// Whether each workspace the person belongs to shares usage. Unknown means it does, the same
	/// default as the server.
	@ObservationIgnored private var workspaceSharing: [String: Bool] = [:]
	/// The app came to the front while consent was given but nobody was signed in yet (a cold start
	/// restores the session a moment later). The `app_opened` is sent once the person is known.
	@ObservationIgnored private var openWaitingForSignIn = false
	/// Cards already counted as shown since launch, like the web's per-page-load record.
	@ObservationIgnored private var impressedCards: Set<String> = []

	static let consentKey = "analytics.consent.v1"
	static let installedKey = "analytics.sent.app_installed.v1"
	static let activeDayKey = "analytics.sent.app_active_day.v1"
	static func firstSignInKey(_ actorId: String) -> String { "analytics.sent.first_sign_in.v1.\(actorId)" }
	static let firstLaunchFlow = "iphone_first_launch"
	static func firstLaunchKey(_ step: FirstLaunchStep, _ actorId: String) -> String {
		"analytics.sent.\(firstLaunchFlow).\(step.rawValue).v1.\(actorId)"
	}
	/// When the person's last first-launch step went out, for `duration_ms` on the next one.
	static func firstLaunchLastKey(_ actorId: String) -> String {
		"analytics.last.\(firstLaunchFlow).v1.\(actorId)"
	}

	/// Keys that usually hold a person's words or identity. Dropped from every event.
	static let blockedKeys: Set<String> = [
		"name", "email", "title", "text", "content", "message", "body", "summary", "description",
		"subject", "query", "label", "note", "phone",
	]

	/// Which app this instance belongs to. The phone's is `shared`; the watch makes its own, and it
	/// follows the phone's consent answer (`follow(consent:)`) because the wrist has no Settings.
	public let surface: AnalyticsSurface

	public init(surface: AnalyticsSurface = .iphone) {
		self.surface = surface
	}

	/// The app opened, and the once-only install and first sign-in events, belong to the phone. The
	/// watch counts its own moments only.
	private var sendsAppLifecycleEvents: Bool { surface == .iphone }

	/// Wires the tool in. A nil sink (no project token in this build) keeps everything inert.
	public func configure(
		sink: (any AnalyticsSink)?, storage: any AnalyticsStorage = UserDefaultsAnalyticsStorage(),
		clock: @escaping @Sendable () -> Date = { Date() }
	) {
		self.sink = sink
		self.storage = storage
		self.clock = clock
		consent = storage.value(for: Self.consentKey).flatMap(AnalyticsConsent.init(rawValue:)) ?? .undecided
		if isActive { sink?.start() }
		syncIdentity()
	}

	/// True when this build can send at all (it has a project token).
	public var isAvailable: Bool { sink != nil }

	/// True when the person has agreed, the build can send and the selected workspace shares usage.
	public var isActive: Bool { sink != nil && consent == .granted && workspaceSharesUsage }

	private var workspaceSharesUsage: Bool {
		workspaceId.map { workspaceSharing[$0] ?? true } ?? true
	}

	/// The one-time question is owed: the build can send, the person is signed in, and they have
	/// not answered yet.
	public var needsConsentPrompt: Bool { isAvailable && consent == .undecided && actorId != nil }

	/// The watch: take the answer the person gave on the phone. Nothing is asked on the wrist, and
	/// undecided on the phone changes nothing here.
	public func follow(consent phoneConsent: AnalyticsConsent) {
		switch phoneConsent {
		case .granted where consent != .granted: setConsent(true)
		case .denied where consent != .denied: setConsent(false)
		default: break
		}
	}

	public func setConsent(_ granted: Bool) {
		storage.set(granted ? AnalyticsConsent.granted.rawValue : AnalyticsConsent.denied.rawValue, for: Self.consentKey)
		consent = granted ? .granted : .denied
		guard let sink else { return }
		if granted {
			sink.start()
			syncIdentity()
			if sendsAppLifecycleEvents { appOpened() }
		} else {
			sink.stop()
			identifiedActorId = nil
			groupedWorkspaceId = nil
		}
	}

	/// The workspaces the person belongs to, with each one's usage-sharing setting. Events waiting
	/// for a workspace that does not share are forgotten at once.
	public func workspacesLoaded(_ workspaces: [WorkspaceSummary]) {
		workspaceSharing = Dictionary(workspaces.map { ($0.id, $0.shareUsage) }) { _, last in last }
		for workspace in workspaces where !workspace.shareUsage { sink?.discardQueued(workspaceId: workspace.id) }
		syncIdentity()
	}

	/// Called whenever the signed-in actor or workspace changes (nil actor = signed out).
	public func sessionChanged(actorId: String?, workspaceId: String?) {
		let signedOut = actorId == nil && self.actorId != nil
		self.actorId = actorId
		self.workspaceId = workspaceId
		if signedOut, isActive {
			sink?.reset()
			identifiedActorId = nil
			groupedWorkspaceId = nil
		}
		syncIdentity()
		if isActive, actorId != nil { sink?.flush() }
	}

	/// Identifies the person, joins the workspace group and sends the once-only events that were
	/// waiting for consent or for a sign-in. The server needs the workspace on every event, so
	/// nothing is marked as sent before there is one.
	private func syncIdentity() {
		guard isActive, let sink, let actorId, workspaceId != nil else { return }
		if identifiedActorId != actorId {
			sink.identify(actorId)
			identifiedActorId = actorId
			groupedWorkspaceId = nil
		}
		if let workspaceId, groupedWorkspaceId != workspaceId {
			sink.group(type: "workspace", key: workspaceId)
			groupedWorkspaceId = workspaceId
		}
		guard sendsAppLifecycleEvents else { return }
		sendOnce(Self.installedKey, event: "app_installed")
		sendOnce(Self.firstSignInKey(actorId), event: "first_sign_in")
		if openWaitingForSignIn {
			openWaitingForSignIn = false
			appOpened()
		}
	}

	private func sendOnce(_ key: String, event: String) {
		guard storage.value(for: key) == nil else { return }
		storage.set("1", for: key)
		track(event)
	}

	/// The app came to the front: `app_opened` every time, `app_active` once per UTC day (the daily
	/// and weekly active people event, same name and `utc_day` as the web app).
	public func appOpened() {
		guard isActive else { return }
		// No actor yet: nothing goes out and the day must not be marked as sent. Remember the open
		// so it goes out as soon as the session is restored.
		guard actorId != nil, workspaceId != nil else {
			openWaitingForSignIn = true
			return
		}
		track("app_opened")
		let day = Self.utcDay(clock())
		if storage.value(for: Self.activeDayKey) != day {
			storage.set(day, for: Self.activeDayKey)
			track("app_active", ["utc_day": .string(day)])
		}
		sink?.flush()
	}

	/// Sends what the sink is holding back (the app is going to the background).
	public func flush() {
		guard isActive else { return }
		sink?.flush()
	}

	/// A main screen came on show.
	public func screen(_ name: String, area: AnalyticsFeatureArea? = nil) {
		var props: AnalyticsProperties = ["screen": .string(name)]
		if let area { props["feature_area"] = .string(area.rawValue) }
		track("screen_viewed", props)
	}

	/// A For you card came on screen: `foryou_card_shown`, once per card per launch (the web's
	/// denominator for `foryou_card_action`). `cardKind` is `decision` or `thread`.
	public func foryouCardShown(cardKind: String, cardId: String) {
		guard isActive, actorId != nil, !impressedCards.contains(cardId) else { return }
		impressedCards.insert(cardId)
		track("foryou_card_shown", ["card_kind": .string(cardKind), "card_id": .string(cardId)])
	}

	/// A person picked an answer on a question card in a chat and sent it. The success event of the
	/// Chat redesign bet, the same name and property as the web. Whole seconds from the card coming
	/// on screen to the tap: a number only, never the question, the options or the answer.
	public func questionAnswered(secondsSinceShown: Int) {
		track("question_answered", ["seconds_since_shown": .int(max(0, secondsSinceShown))])
	}

	/// One step of the person's first launch happened: `flow_step` with flow `iphone_first_launch`,
	/// the person's own id as `flow_id` (as the web does for its once-per-person steps) and
	/// `duration_ms` since their previous first-launch step. Sent once per person, so the call sites
	/// can call it every time the moment comes round. Nothing is marked as sent while sending is off
	/// or nobody is signed in, so the step still counts once they are.
	public func firstLaunch(_ step: FirstLaunchStep) {
		guard isActive, let actorId, workspaceId != nil else { return }
		let key = Self.firstLaunchKey(step, actorId)
		guard storage.value(for: key) == nil else { return }
		storage.set("1", for: key)
		var props: AnalyticsProperties = [
			"flow": .string(Self.firstLaunchFlow), "step": .string(step.rawValue),
			"flow_id": .string(actorId),
		]
		let nowMs = Int(clock().timeIntervalSince1970 * 1000)
		let lastKey = Self.firstLaunchLastKey(actorId)
		if let last = storage.value(for: lastKey).flatMap({ Int($0) }) {
			props["duration_ms"] = .int(max(0, nowMs - last))
		}
		storage.set(String(nowMs), for: lastKey)
		track("flow_step", props)
	}

	/// A chat was created on the server. `participants` are the people and agents the person picked
	/// (not themselves). The agent's name only feeds the web's kebab-cased role (`chief-of-staff`),
	/// and only when the chat has that one agent and nobody else. `entryPoint` says where the person
	/// started it: `agent_one_shot` (the default) or `person_message_row` (the Message icon on a Members row).
	public func chatSessionStarted(
		conversationId: String, participants: [ChatParticipant], entryPoint: String = "agent_one_shot"
	) {
		var props: AnalyticsProperties = [
			"entity_id": .string(conversationId), "entity_type": "session", "source": "iphone",
			"entry_point": .string(entryPoint), "participant_count": .int(participants.count),
		]
		if participants.count == 1, let only = participants.first, only.kind == .agent,
			let role = Self.agentRole(only.name)
		{
			props["entry_agent_role"] = .string(role)
		}
		track("chat_session_started", props)
	}

	/// A result was opened from the Search tab. Kinds, counts and the opened row's id only: never the
	/// words typed. `position` is 1-based in the order shown (0 when the row is not in the list, as
	/// when it came from Recent). The server adds `surface: iphone`.
	public func searchResultOpened(
		entityId: String, entityType: String, resultGroup: String, position: Int, resultCount: Int, hasQuery: Bool
	) {
		track(
			"search_result_opened",
			[
				"entity_id": .string(entityId), "entity_type": .string(entityType),
				"result_group": .string(resultGroup), "position": .int(position),
				"result_count": .int(resultCount), "has_query": .bool(hasQuery),
			])
	}

	/// An object was created and the server confirmed it. `type` is the object's own type (bet,
	/// insight, task...), sent as `object_subtype` like the web.
	public func objectCreated(id: String, type: String) {
		track(
			"object_created",
			[
				"entity_id": .string(id), "entity_type": "object", "source": "iphone",
				"object_subtype": .string(type),
			])
	}

	/// An existing object was changed and the server confirmed it. Same names as the web's
	/// `object_updated` (`mutation_type` is `field` for a title, description or property edit).
	/// Ids and counts only, never the text that changed.
	public func objectUpdated(id: String, mutationType: String) {
		track(
			"object_updated",
			[
				"object_id": .string(id), "mutation_type": .string(mutationType), "via": "single",
				"bulk_batch_size": 1,
			])
	}

	/// A tap on a delivered push. Says which notification it was and what kind (`notification_id`
	/// and `notification_type` from the push payload), so opens can be set against the server's
	/// `notification_sent`. Only an id and a plain category go out; a value of any other shape is dropped.
	public func pushNotificationOpened(notificationId: String?, type: String?) {
		var props: AnalyticsProperties = [:]
		if let notificationId, Self.isPlainId(notificationId) { props["notification_id"] = .string(notificationId) }
		if let type, Self.isPlainId(type) { props["type"] = .string(type) }
		track("push_notification_opened", props)
	}

	private static func isPlainId(_ value: String) -> Bool {
		!value.isEmpty && value.count <= 64
			&& value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-") }
	}

	/// Sends one event if the person has agreed and is signed in.
	public func track(_ event: String, _ properties: AnalyticsProperties = [:]) {
		guard isActive, let sink, let actorId else { return }
		sink.capture(event, properties: Self.compose(
			event: event, properties: properties, actorId: actorId, workspaceId: workspaceId,
			surface: surface))
	}

	/// The properties an event leaves with: caller values minus blocked keys, then the shared ones.
	static func compose(
		event: String, properties: AnalyticsProperties, actorId: String, workspaceId: String?,
		surface: AnalyticsSurface = .iphone
	) -> AnalyticsProperties {
		var result: AnalyticsProperties = [:]
		if let area = AnalyticsFeatureArea.forEvent(event) { result["feature_area"] = .string(area.rawValue) }
		for (key, value) in properties where !blockedKeys.contains(key.lowercased()) {
			result[key] = value
		}
		if let workspaceId { result["workspace_id"] = .string(workspaceId) }
		result["actor_id"] = .string(actorId)
		result["actor_type"] = "human"
		result["surface"] = .string(surface.rawValue)
		return result
	}

	static func utcDay(_ date: Date) -> String {
		let formatter = ISO8601DateFormatter()
		formatter.formatOptions = [.withFullDate]
		formatter.timeZone = TimeZone(identifier: "UTC")
		return formatter.string(from: date)
	}

	/// The web's `deriveEntryAgentRole`: "Chief of Staff" becomes "chief-of-staff".
	static func agentRole(_ name: String?) -> String? {
		guard let name else { return nil }
		var out = ""
		var pendingSeparator = false
		for scalar in name.lowercased().unicodeScalars {
			if (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9") {
				if pendingSeparator, !out.isEmpty { out.append("-") }
				pendingSeparator = false
				out.unicodeScalars.append(scalar)
			} else {
				pendingSeparator = true
			}
		}
		return out.isEmpty ? nil : out
	}

	/// Web-style stable id for a choice label: "7-day window" becomes "7_day_window".
	public static func slug(_ label: String) -> String {
		let lowered = label.lowercased()
		var out = ""
		var pendingSeparator = false
		for scalar in lowered.unicodeScalars {
			if (scalar >= "a" && scalar <= "z") || (scalar >= "0" && scalar <= "9") {
				if pendingSeparator, !out.isEmpty { out.append("_") }
				pendingSeparator = false
				out.unicodeScalars.append(scalar)
			} else {
				pendingSeparator = true
			}
		}
		return String(out.prefix(40)).isEmpty ? "option" : String(out.prefix(40))
	}
}
