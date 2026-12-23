#if os(iOS)
	@preconcurrency import ActivityKit
	import Foundation
	import MaskinCore

	/// ActivityKit's synchronous getters (`activities`, `activityState`, `areActivitiesEnabled`)
	/// wait on a queue ActivityKit shares with the system. Called on the main thread during scene
	/// creation they deadlocked, and iOS ended the app (watchdog 8BADF00D, seen on an iPad on
	/// 5 Dec). Run them here, off the main thread, and hop back only with plain values.
	func offMainThread<T: Sendable>(_ work: @escaping @Sendable () async -> T) async -> T {
		await Task.detached(priority: .userInitiated) { await work() }.value
	}

	/// ActivityKit side of `AgentsActivityCoordinator`: starts, updates and ends the one
	/// `MaskinAgentsAttributes` activity, and forwards the push tokens (push-to-start, and the
	/// activity's own update token) so the coordinator can register them with the backend.
	///
	/// Also adopts an activity the backend started by push while the app was not running, and
	/// collapses duplicates (a push-to-start racing a foreground start) down to one.
	/// REQUIRES a real device to verify: the simulator does not deliver Live Activity pushes.
	@MainActor
	final class AgentsActivityHost: AgentsActivityHosting {
		private weak var coordinator: AgentsActivityCoordinator?
		private var observing: Set<String> = []
		private var tasks: [Task<Void, Never>] = []

		/// Runs inside the app's `init`, on the main thread, while the scene is being created, so it
		/// must not touch ActivityKit's synchronous getters (see `offMainThread`).
		func attach(_ coordinator: AgentsActivityCoordinator) {
			self.coordinator = coordinator
			tasks.append(Task { [weak self] in await self?.startObserving() })
		}

		private func startObserving() async {
			let existing = await offMainThread { () -> [Activity<MaskinAgentsAttributes>]? in
				guard ActivityAuthorizationInfo().areActivitiesEnabled else { return nil }
				return Activity<MaskinAgentsAttributes>.activities
			}
			guard let existing else { return }
			// No automatic card any more, so no push-to-start token is worth registering.
			if coordinator?.startsAutomatically == true, #available(iOS 17.2, *) {
				tasks.append(
					Task.detached { [weak self] in
						for await data in Activity<MaskinAgentsAttributes>.pushToStartTokenUpdates {
							await self?.coordinator?.pushToStartTokenChanged(data.pushTokenHex)
						}
					})
			}
			// Activities started by a push-to-start arrive here, with no `request` call from us.
			tasks.append(
				Task.detached { [weak self] in
					for await activity in Activity<MaskinAgentsAttributes>.activityUpdates {
						await self?.observe(activity)
					}
				})
			for activity in existing { observe(activity) }
		}

		private func observe(_ activity: Activity<MaskinAgentsAttributes>) {
			guard observing.insert(activity.id).inserted else { return }
			tasks.append(
				Task.detached { [weak self] in
					for await data in activity.pushTokenUpdates {
						// Only the activity on screen owns the device's update token.
						guard await self?.currentID() == activity.id else { continue }
						await self?.coordinator?.updateTokenChanged(data.pushTokenHex)
					}
				})
			tasks.append(
				Task.detached { [weak self] in
					for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
						// Another live one (a duplicate we collapsed) means the card is still there.
						if await self?.currentID() == nil { await self?.coordinator?.activityEnded() }
						return
					}
				})
		}

		/// The one live activity. Should two exist (push-to-start raced a local start), the older
		/// one stays and the newer is ended silently.
		private func current() async -> Activity<MaskinAgentsAttributes>? {
			await offMainThread { Self.pickCurrent() }
		}

		/// For the detached listeners: an id crosses back to them, an `Activity` does not.
		private func currentID() async -> String? { await current()?.id }

		private nonisolated static func pickCurrent() -> Activity<MaskinAgentsAttributes>? {
			let live = Activity<MaskinAgentsAttributes>.activities.filter { $0.activityState == .active }
			guard let keep = live.min(by: { $0.id < $1.id }) else { return nil }
			for extra in live where extra.id != keep.id {
				Task { await extra.end(nil, dismissalPolicy: .immediate) }
			}
			return keep
		}

		func activeIdentity() async -> AgentsActivityIdentity? { await current()?.attributes.identity }

		func start(_ identity: AgentsActivityIdentity, state: AgentsActivityState) async {
			guard await offMainThread({ ActivityAuthorizationInfo().areActivitiesEnabled }) else { return }
			if let existing = await current() {
				// Already on screen (adopted or raced): bring it up to date instead of doubling.
				if existing.attributes.identity == identity {
					await existing.update(Self.content(state))
				} else {
					await existing.end(nil, dismissalPolicy: .immediate)
				}
				return
			}
			do {
				let activity = try Activity.request(
					attributes: MaskinAgentsAttributes(identity), content: Self.content(state), pushType: .token)
				observe(activity)
			} catch {
				// Denied, or too many activities: the agents simply have no card.
			}
		}

		func update(_ identity: AgentsActivityIdentity, state: AgentsActivityState) async {
			guard let activity = await current(), activity.attributes.identity == identity else { return }
			await activity.update(Self.content(state))
		}

		func end(_ identity: AgentsActivityIdentity, state: AgentsActivityState, dismissAfter: TimeInterval) async {
			guard let activity = await current(), activity.attributes.identity == identity else { return }
			await activity.end(
				ActivityContent(state: state, staleDate: nil),
				dismissalPolicy: .after(Date().addingTimeInterval(dismissAfter)))
		}

		func cards() async -> [AgentsActivityCard] {
			await offMainThread {
				Activity<MaskinAgentsAttributes>.activities
					.filter { $0.activityState == .active || $0.activityState == .stale }
					.map { AgentsActivityCard(id: $0.id, workspaceId: $0.attributes.workspaceId) }
			}
		}

		func endNow(cardID: String) async {
			await offMainThread {
				guard let activity = Activity<MaskinAgentsAttributes>.activities.first(where: { $0.id == cardID })
				else { return }
				await activity.end(nil, dismissalPolicy: .immediate)
			}
		}

		func endAll() async {
			await offMainThread {
				for activity in Activity<MaskinAgentsAttributes>.activities {
					await activity.end(nil, dismissalPolicy: .immediate)
				}
			}
		}

		/// If updates stop arriving (server down, app killed), the card reads stale after 15 min.
		private static func content(_ state: AgentsActivityState) -> ActivityContent<AgentsActivityState> {
			ActivityContent(state: state, staleDate: Date().addingTimeInterval(15 * 60))
		}
	}

	/// Starts, updates and ends the flow-cycle activity for flows the person follows (Notifications
	/// → Flows). Driven by `CycleActivityController` from the foreground flow list: state comes from
	/// the cycle, never a timer. Background updates need the push path main's API lacks.
	@MainActor
	final class CycleActivityHost: CycleActivityHosting {
		private func activity(flowId: String) -> Activity<MaskinCycleAttributes>? {
			Activity<MaskinCycleAttributes>.activities.first { $0.attributes.flowId == flowId }
		}

		func start(flowId: String, workspaceId: String, state: CycleActivityState) {
			guard ActivityAuthorizationInfo().areActivitiesEnabled, activity(flowId: flowId) == nil
			else { return }
			let attributes = MaskinCycleAttributes(flowId: flowId, workspaceId: workspaceId, objectId: flowId)
			_ = try? Activity.request(
				attributes: attributes,
				content: ActivityContent(state: state, staleDate: Date().addingTimeInterval(15 * 60)),
				pushType: nil)
		}

		/// A cycle that ended needing the reader stays up as "NEEDS YOU" until opened, or eight hours.
		func update(flowId: String, state: CycleActivityState) async {
			guard let activity = activity(flowId: flowId) else { return }
			let stale = state.phase == .needsYou
				? Date().addingTimeInterval(CycleActivityState.needsYouLifetime)
				: Date().addingTimeInterval(15 * 60)
			await activity.update(ActivityContent(state: state, staleDate: stale))
		}

		func end(flowId: String) async {
			guard let activity = activity(flowId: flowId) else { return }
			await activity.end(nil, dismissalPolicy: .immediate)
		}
	}

	/// Starts, updates and ends the one live-meeting activity, driven by the meeting screen.
	@MainActor
	final class MeetingActivityHost: MeetingActivityHosting {
		private var activity: Activity<MaskinMeetingAttributes>? {
			Activity<MaskinMeetingAttributes>.activities.first
		}

		func start(meetingId: String, workspaceId: String, conversationId: String?, state: MeetingActivityState) {
			guard ActivityAuthorizationInfo().areActivitiesEnabled, activity == nil else { return }
			let attributes = MaskinMeetingAttributes(
				meetingId: meetingId, workspaceId: workspaceId, conversationId: conversationId)
			_ = try? Activity.request(
				attributes: attributes, content: ActivityContent(state: state, staleDate: nil), pushType: nil)
		}

		func update(state: MeetingActivityState) async {
			await activity?.update(ActivityContent(state: state, staleDate: nil))
		}

		func end() async {
			for live in Activity<MaskinMeetingAttributes>.activities {
				await live.end(nil, dismissalPolicy: .immediate)
			}
		}
	}

	/// Starts, updates and ends the opt-in "Following an agent" cards, one per followed session.
	/// Local only: the app has no push path for it, so a card is kept current while the app runs
	/// and reads stale after 15 minutes without an update.
	@MainActor
	final class FollowActivityHost: FollowActivityHosting {
		private func activity(sessionId: String) -> Activity<MaskinFollowAttributes>? {
			Activity<MaskinFollowAttributes>.activities.first { $0.attributes.target.sessionId == sessionId }
		}

		private static func content(_ state: FollowActivityState) -> ActivityContent<FollowActivityState> {
			ActivityContent(
				state: state, staleDate: Date().addingTimeInterval(FollowActivityState.staleAfter))
		}

		/// Stored, because the chat screen reads it on every redraw and ActivityKit's own getter
		/// waits on a system queue (see `offMainThread`). False until the first refresh.
		private(set) var isAvailable = false

		func refreshAvailability() async {
			isAvailable = await offMainThread { ActivityAuthorizationInfo().areActivitiesEnabled }
		}

		func start(_ target: FollowTarget, state: FollowActivityState) -> Bool {
			guard isAvailable else { return false }
			if activity(sessionId: target.sessionId) != nil { return true }
			do {
				_ = try Activity.request(
					attributes: MaskinFollowAttributes(target: target), content: Self.content(state), pushType: nil)
				return true
			} catch {
				// Over the system's limit of live activities, or refused.
				return false
			}
		}

		func update(sessionId: String, state: FollowActivityState) async {
			await activity(sessionId: sessionId)?.update(Self.content(state))
		}

		func end(sessionId: String, state: FollowActivityState?, dismissAfter: TimeInterval) async {
			guard let activity = activity(sessionId: sessionId) else { return }
			// A card adopted after a relaunch has no state of ours: take what it shows and mark it done.
			var last = state
			if last == nil, dismissAfter > 0 {
				var adopted = activity.content.state
				adopted.phase = .finished
				last = adopted
			}
			let content = last.map { ActivityContent(state: $0, staleDate: nil) }
			if dismissAfter > 0 {
				await activity.end(content, dismissalPolicy: .after(Date().addingTimeInterval(dismissAfter)))
			} else {
				await activity.end(content, dismissalPolicy: .immediate)
			}
		}

		func activeSessionIds() async -> Set<String> {
			await offMainThread {
				Set(
					Activity<MaskinFollowAttributes>.activities
						.filter { $0.activityState == .active || $0.activityState == .stale }
						.map { $0.attributes.target.sessionId })
			}
		}

		func endAll() async {
			await offMainThread {
				for activity in Activity<MaskinFollowAttributes>.activities {
					await activity.end(nil, dismissalPolicy: .immediate)
				}
			}
		}
	}

	extension Data {
		fileprivate var pushTokenHex: String { map { String(format: "%02x", $0) }.joined() }
	}
#endif
