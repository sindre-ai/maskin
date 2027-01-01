import Foundation
import Observation

/// One trigger on its detail screen: an editable copy, save, enable/disable and delete.
@MainActor
@Observable
public final class TriggerDetailStore {
	public private(set) var trigger: Trigger
	public var edit: TriggerEdit
	public private(set) var directory: ActorDirectory
	public private(set) var isSaving = false
	public private(set) var isDeleted = false
	/// The last runs (newest first); empty until loaded or when the server has none.
	public private(set) var runs: [TriggerRun] = []
	/// The backoff the server reported when the screen last read this trigger; `nil` when none, or
	/// when the server is older and doesn't send the field.
	public private(set) var backoff: TriggerBackoff?
	/// Last failure, shown inline by the screen.
	public var error: String?

	@ObservationIgnored private let api: any TriggersAPI
	@ObservationIgnored private let events: EventHub?
	@ObservationIgnored private var listener: Task<Void, Never>?
	@ObservationIgnored private var intents = IntentKeys()
	/// Called with every server-confirmed copy so the list can show it without refetching.
	@ObservationIgnored public var onSaved: ((Trigger) -> Void)?
	@ObservationIgnored public var onDeleted: ((String) -> Void)?

	public init(
		trigger: Trigger, directory: ActorDirectory = ActorDirectory(), api: any TriggersAPI,
		events: EventHub?
	) {
		self.trigger = trigger
		self.edit = TriggerEdit(trigger)
		self.directory = directory
		self.api = api
		self.events = events
	}

	public var isDirty: Bool { !edit.patch(from: trigger).isEmpty }
	public var canSave: Bool { isDirty && edit.isValid && !isSaving }
	public var agentName: String { directory.name(trigger.targetActorID) ?? L10n.tr("Unknown agent") }

	/// When a scheduled trigger fires next, from its stored schedule (evaluated in UTC, like the
	/// server).
	public func nextRun(now: Date = Date()) -> Date? {
		guard trigger.enabled else { return nil }
		return trigger.schedule?.nextFire(after: now)
	}

	/// The next run's clock time in the viewer's zone, shown beside the UTC schedule; `nil` when
	/// there is nothing to add (same as UTC, hourly, off, or not editable).
	public func nextRunLocalEquivalent(now: Date = Date(), timeZone: TimeZone = .current) -> String? {
		guard trigger.enabled else { return nil }
		return trigger.schedule?.localEquivalent(after: now, timeZone: timeZone)
	}

	/// "In backoff until Dec 3, 10:56 AM" while an enabled trigger is waiting out a backoff, else
	/// `nil`. Same wording and time format as the web trigger page.
	public func backoffLabel(
		now: Date = Date(), locale: Locale = UIFormat.locale,
		timeZone: TimeZone = .autoupdatingCurrent
	) -> String? {
		guard trigger.enabled, let backoff, backoff.isActive(at: now) else { return nil }
		let style = Date.FormatStyle(locale: locale, timeZone: timeZone)
			.month(.abbreviated).day().hour().minute()
		return L10n.tr("In backoff until {{when}}", ["when": backoff.until.formatted(style)])
	}

	// MARK: Loading

	public func start() async {
		if listener == nil, let events {
			let stream = events.subscribe()
			listener = Task { [weak self] in
				for await signal in stream {
					guard let self else { return }
					switch signal {
					case .reconnected: await self.refresh()
					case .event(let e) where e.entityType == .trigger && e.entityId == self.trigger.id:
						await self.refresh()
					case .event(let e) where e.entityType == .session:
						await self.loadRuns()
					default: break
					}
				}
			}
		}
		if directory.byID.isEmpty, let actors = try? await api.actors() {
			directory = ActorDirectory(actors)
		}
		await loadRuns()
		await loadBackoff()
	}

	/// The trigger's current backoff. A failure leaves what is on screen; it is context, not required.
	public func loadBackoff() async {
		// A read that succeeds with no backoff clears it; one that throws keeps the last value.
		do { backoff = try await api.backoff(triggerID: trigger.id) } catch {}
	}

	/// The last three runs. A failure leaves what is on screen; runs are context, not required.
	public func loadRuns() async {
		if let fresh = try? await api.recentRuns(triggerID: trigger.id, limit: Self.runLimit) {
			runs = Array(fresh.prefix(Self.runLimit))
		}
	}

	public static let runLimit = 3

	public func stop() {
		listener?.cancel()
		listener = nil
	}

	/// `deinit` may run on any thread, so it only touches the (thread-safe) task handle. A screen
	/// that goes away without calling `stop()` must not leave its event subscription in the hub for
	/// the life of the process.
	deinit {
		listener?.cancel()
	}

	/// Re-read the trigger. An unsaved edit is kept; a clean one follows the server.
	public func refresh() async {
		guard !isSaving, let listing = try? await api.listPage() else { return }
		guard let fresh = listing.triggers.first(where: { $0.id == trigger.id }) else {
			// Missing from a list that stopped early is unknown, not deleted.
			if listing.isComplete { isDeleted = true }
			return
		}
		let wasClean = !isDirty
		trigger = fresh
		if wasClean { edit = TriggerEdit(fresh) }
		await loadBackoff()
	}

	// MARK: Writes

	public func save() async {
		let patch = edit.patch(from: trigger)
		guard !patch.isEmpty, edit.isValid, !isSaving else { return }
		isSaving = true
		error = nil
		defer { isSaving = false }
		do {
			// Saving the same edit again after a lost response reuses its key.
			let intent = "save:\(trigger.id):\(Self.fingerprint(patch))"
			let saved = try await api.update(
				id: trigger.id, patch: patch, idempotencyKey: intents.key(for: intent))
			intents.succeeded(intent)
			trigger = saved
			edit = TriggerEdit(saved)
			onSaved?(saved)
		} catch {
			self.error = AutomationError.message(error)
		}
	}

	public func discardChanges() {
		edit = TriggerEdit(trigger)
		error = nil
	}

	public func setEnabled(_ enabled: Bool) async {
		guard trigger.enabled != enabled else { return }
		let previous = trigger.enabled
		trigger.enabled = enabled
		error = nil
		do {
			let intent = "enable:\(trigger.id):\(enabled)"
			let saved = try await api.update(
				id: trigger.id, patch: TriggerPatch(enabled: enabled),
				idempotencyKey: intents.key(for: intent))
			intents.succeeded(intent)
			trigger.enabled = saved.enabled
			onSaved?(trigger)
		} catch {
			trigger.enabled = previous
			self.error = TriggersStore.turnFailed(enabled: enabled, error: error)
		}
	}

	public func delete() async {
		do {
			let intent = "delete:\(trigger.id)"
			try await api.delete(id: trigger.id, idempotencyKey: intents.key(for: intent))
			intents.succeeded(intent)
			isDeleted = true
			onDeleted?(trigger.id)
		} catch {
			self.error = L10n.tr("Couldn't delete this trigger. {{reason}}", ["reason": AutomationError.message(error)])
		}
	}

	private static func fingerprint(_ patch: TriggerPatch) -> String {
		"\(patch.name ?? "-")|\(patch.actionPrompt ?? "-")|\(patch.targetActorID ?? "-")|"
			+ "\(patch.enabled.map(String.init) ?? "-")|\(String(describing: patch.config))"
	}
}
