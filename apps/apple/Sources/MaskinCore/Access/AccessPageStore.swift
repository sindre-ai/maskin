import Foundation
import Observation

/// The two taps on a held action.
public enum HeldActionTap: Sendable { case cancel, markWrong }

/// The one access page: pick an agent, see every thing it may use with its rung, change a rung.
@MainActor
@Observable
public final class AccessPageStore {
	public enum Phase: Equatable, Sendable {
		case idle, loading, loaded
		case failed(String)
	}

	public private(set) var phase: Phase = .idle
	public private(set) var snapshot: AccessPageSnapshot?
	public var selectedAgentId: String?
	public private(set) var actionError: String?
	/// The Who may sheet that is open, and the thing it is for.
	public private(set) var whoMay: WhoMaySheetData?
	public private(set) var whoMayThing: AccessThing?
	public private(set) var whoMayError: String?
	/// The switches of the new protections. Empty for a caller who cannot edit.
	public private(set) var protections: [AccessProtection] = []
	/// Held actions, waiting first and then those that settled in the last 7 days, as the server orders them.
	public private(set) var heldActions: [HeldAction] = []

	/// What the last read of Activity today held, for the agent it names.
	public private(set) var activity: AgentActivityToday?
	public private(set) var activityError: String?
	public private(set) var limitsError: String?

	@ObservationIgnored private let remote: any AccessPageRemote

	public init(remote: any AccessPageRemote) { self.remote = remote }

	public var canEdit: Bool { snapshot?.canEdit ?? false }

	public var agents: [AccessAgent] { snapshot?.agents ?? [] }

	public var selectedAgent: AccessAgent? {
		agents.first { $0.id == selectedAgentId } ?? agents.first
	}

	public var floors: [AccessFloor] { snapshot?.floors ?? [] }

	/// The things the selected agent has a grant for, A to Z by name.
	public var rows: [AccessThing] {
		guard let snapshot, let agent = selectedAgent else { return [] }
		let ids = Set(snapshot.grants.filter { $0.agent == agent.id }.map(\.thing))
		return snapshot.things.filter { ids.contains($0.id) }
			.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
	}

	public func rung(of thing: AccessThing) -> AccessRung {
		guard let agent = selectedAgent,
			let grant = snapshot?.grants.first(where: { $0.agent == agent.id && $0.thing == thing.id })
		else { return .off }
		return AccessRung(rawValue: grant.rung) ?? .off
	}

	/// Every connected thing, A to Z by name: the Tools tab.
	public var allThings: [AccessThing] {
		(snapshot?.things ?? []).sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
	}

	/// The selected agent's grant on a thing, or nil when it has none.
	public func grant(of thing: AccessThing) -> AccessGrant? {
		guard let agent = selectedAgent else { return nil }
		return snapshot?.grants.first { $0.agent == agent.id && $0.thing == thing.id }
	}

	/// The rung of one tool: its group's rung when the server holds one, else the thing's rung.
	public func rung(of tool: AccessTool, in thing: AccessThing) -> AccessRung? {
		guard let grant = grant(of: thing) else { return nil }
		if let group = tool.group, let raw = grant.groupRungs[group], let rung = AccessRung(rawValue: raw) {
			return rung
		}
		return AccessRung(rawValue: grant.rung)
	}

	/// The tools of a thing, A to Z by name.
	public func tools(of thing: AccessThing) -> [AccessTool] {
		thing.tools.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
	}

	/// The thing as the latest snapshot holds it, so an open tool page follows a refresh.
	public func thing(id: String) -> AccessThing? { snapshot?.things.first { $0.id == id } }

	/// The changed tools of a thing, A to Z by name.
	public func changedTools(of thing: AccessThing) -> [String] {
		thing.changedTools.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
	}

	/// Approves the changed definitions of a thing, then reloads. It changes no rung. If the server
	/// refuses, the mark stays and the error shows.
	public func approveToolChanges(of thing: AccessThing) async {
		actionError = nil
		do {
			try await remote.approveToolChanges(thing: thing.id)
			await load()
		} catch {
			actionError = Self.text(error)
		}
	}

	/// A person trusts a tool server as it is now, then the page reloads. If the server refuses,
	/// nothing changes and the error shows.
	public func trustToolServer(of thing: AccessThing) async {
		actionError = nil
		do {
			try await remote.trustToolServer(thing: thing.id)
			await load()
		} catch {
			actionError = Self.text(error)
		}
	}

	/// Flags the changed or new tools of a tool server, then reloads.
	public func flagToolServer(of thing: AccessThing) async {
		actionError = nil
		do {
			try await remote.flagToolServer(thing: thing.id)
			await load()
		} catch {
			actionError = Self.text(error)
		}
	}

	/// Lifts a flag, then reloads. The view asks for a confirm first. It does not approve.
	public func liftToolFlag(of thing: AccessThing) async {
		actionError = nil
		do {
			try await remote.liftToolFlag(thing: thing.id)
			await load()
		} catch {
			actionError = Self.text(error)
		}
	}

	/// Activity today of the selected agent. Nil while another agent's is the one held, so a picker
	/// change never shows the wrong agent's counts.
	public var selectedActivity: AgentActivityToday? {
		guard let activity, activity.agentId == selectedAgent?.id else { return nil }
		return activity
	}

	/// Reads Activity today of the selected agent. A failed read keeps what the page has for that
	/// agent and says so. The view calls it only when the flag is on.
	public func loadActivity() async {
		guard let agent = selectedAgent else { return }
		activityError = nil
		do {
			let fresh = try await remote.activityToday(agent: agent.id)
			// The picker moved while this was in flight: that answer is for another agent.
			guard agent.id == selectedAgent?.id else { return }
			activity = fresh
		} catch {
			guard agent.id == selectedAgent?.id else { return }
			activityError = Self.activityText(error)
		}
	}

	/// The dialog opens clean: an error from an earlier try does not show again.
	public func clearLimitsError() { limitsError = nil }

	/// Saves the limits of the selected agent. The server answers with the refreshed activity.
	/// Returns true when it saved. Says so and changes nothing if the server refuses.
	@discardableResult
	public func setLimits(_ draft: AgentLimitsDraft) async -> Bool {
		guard canEdit, let agent = selectedAgent else { return false }
		limitsError = nil
		do {
			let fresh = try await remote.setAgentLimits(agent: agent.id, limits: draft)
			if agent.id == selectedAgent?.id { activity = fresh }
			return true
		} catch {
			limitsError = Self.text(error)
			return false
		}
	}

	/// Cancel on a call that waits to go out. A call that cannot be cancelled is not sent to the
	/// server. The lists are read again either way, so a call that already went shows as it is.
	public func cancelWaiting(_ call: AgentActivityToday.Waiting) async {
		guard call.canCancel else { return }
		activityError = nil
		do {
			try await remote.cancelHeldAction(id: call.id)
		} catch {
			activityError = Self.text(error)
		}
		await loadHeldActions()
		let kept = activityError
		await loadActivity()
		if let kept { activityError = kept }
	}

	public func narrowedBy(_ thing: AccessThing) -> Int {
		guard let agent = selectedAgent else { return 0 }
		return snapshot?.grants.first(where: { $0.agent == agent.id && $0.thing == thing.id })?
			.narrowedBy ?? 0
	}

	/// The Stop of the whole workspace, if it is on.
	public var workspaceStop: AccessStop? { snapshot?.stops.first { $0.agent == nil } }

	/// The Stop of the selected agent on its own, if it is on.
	public var agentStop: AccessStop? {
		guard let agent = selectedAgent else { return nil }
		return snapshot?.stops.first { $0.agent == agent.id }
	}

	/// Whether an agent shows as stopped: on its own or through the workspace Stop.
	public func isStopped(_ agent: AccessAgent) -> Bool {
		workspaceStop != nil || snapshot?.stops.contains { $0.agent == agent.id } == true
	}

	/// Resume of one agent is not offered while the workspace Stop is on.
	public var canResumeAgent: Bool { canEdit && agentStop != nil && workspaceStop == nil }

	/// Stop one agent, or every agent when `agent` is nil. Says so and changes nothing if refused.
	public func stop(agent: AccessAgent?) async {
		await press { try await self.remote.stop(agent: agent?.id) }
	}

	/// Resume one agent, or the workspace Stop when `agent` is nil. Grants were never touched, so
	/// the rungs from before come back as they were.
	public func resume(agent: AccessAgent?) async {
		await press { try await self.remote.resume(agent: agent?.id) }
	}

	private func press(_ action: () async throws -> Void) async {
		actionError = nil
		do {
			try await action()
			await load()
		} catch {
			actionError = Self.text(error)
		}
	}

	public func load() async {
		if snapshot == nil { phase = .loading }
		do {
			snapshot = try await remote.page()
			phase = .loaded
		} catch {
			// A refresh that fails keeps the page it has.
			if snapshot == nil { phase = .failed(Self.text(error)) }
		}
		await loadProtections()
		await loadHeldActions()
	}

	/// A failed read keeps the list it has: the page stays, the section just does not refresh.
	func loadHeldActions() async {
		if let fresh = try? await remote.heldActions() { heldActions = fresh }
	}

	/// Cancel while it waits, Mark wrong after it went. The server decides which tap is open, so a
	/// tap that is not open is not sent. Says so and changes nothing if the server refuses.
	public func tap(_ tap: HeldActionTap, on action: HeldAction) async {
		switch tap {
		case .cancel: guard action.canCancel else { return }
		case .markWrong: guard action.canMarkWrong else { return }
		}
		actionError = nil
		do {
			switch tap {
			case .cancel: try await remote.cancelHeldAction(id: action.id)
			case .markWrong: try await remote.markHeldActionWrong(id: action.id)
			}
		} catch {
			actionError = Self.text(error)
		}
		await loadHeldActions()
		if let fresh = try? await remote.page() { snapshot = fresh }
	}

	/// The switches are for a person who is an admin or owner. Others never ask for them, and a
	/// failed read leaves the section out rather than the page.
	func loadProtections() async {
		guard canEdit else {
			protections = []
			return
		}
		if let fresh = try? await remote.protections() {
			protections = fresh.filter { $0.words != nil }
		}
	}

	/// Flips one switch. Shows the new state at once and puts the old one back if the server refuses.
	public func setProtection(_ protection: AccessProtection, on: Bool) async {
		guard protection.isOn != on, !(protection.locked && !on) else { return }
		let before = protections
		actionError = nil
		protections = protections.map { item in
			guard item.protection == protection.protection else { return item }
			var changed = item
			changed.mode = on ? "on" : "shadow"
			return changed
		}
		do {
			try await remote.setProtection(protection.protection, on: on)
			await loadProtections()
		} catch {
			protections = before
			actionError = Self.text(error)
		}
	}

	/// One tap turns every switch that only counts on.
	public func turnAllProtectionsOn() async {
		let before = protections
		actionError = nil
		do {
			try await remote.turnAllProtectionsOn()
			await loadProtections()
		} catch {
			protections = before
			actionError = Self.text(error)
		}
	}

	/// Shows the new rung at once and puts the old one back if the server refuses.
	public func set(_ rung: AccessRung, for thing: AccessThing) async {
		guard let agent = selectedAgent, let before = snapshot else { return }
		let from = self.rung(of: thing)
		guard rung != from else { return }
		actionError = nil
		replace(rung, agent: agent.id, thing: thing.id)
		do {
			try await remote.setRung(thing: thing.id, agent: agent.id, rung: rung)
			await load()
		} catch {
			snapshot = before
			actionError = Self.text(error)
		}
	}

	/// Opens the Who may sheet for one thing, read from the server.
	public func openWhoMay(_ thing: AccessThing) async {
		whoMayError = nil
		whoMayThing = thing
		whoMay = nil
		do {
			whoMay = try await remote.whoMay(thing: thing.id)
		} catch {
			whoMayError = Self.text(error)
		}
	}

	public func closeWhoMay() {
		whoMay = nil
		whoMayThing = nil
		whoMayError = nil
	}

	/// Saves one rule. When its scope moved, the old rule goes too. Returns true when it saved.
	@discardableResult
	public func saveRule(_ draft: WhoMayRuleDraft) async -> Bool {
		whoMayError = nil
		do {
			try await remote.saveRule(draft)
			if draft.scopeMoved, let old = draft.replaces { try await remote.removeRule(id: old.id) }
		} catch {
			whoMayError = Self.text(error)
			await reloadWhoMay()
			return false
		}
		await reloadWhoMay()
		return true
	}

	public func removeRule(_ rule: WhoMayRule) async {
		whoMayError = nil
		do {
			try await remote.removeRule(id: rule.id)
		} catch {
			whoMayError = Self.text(error)
		}
		await reloadWhoMay()
	}

	/// Reads the sheet again, and the page behind it, so the count of rules that narrow a thing is right.
	private func reloadWhoMay() async {
		if let thing = whoMayThing, let fresh = try? await remote.whoMay(thing: thing.id) {
			whoMay = fresh
		}
		await load()
	}

	private func replace(_ rung: AccessRung, agent: String, thing: String) {
		guard var current = snapshot else { return }
		current.grants = current.grants.map { grant in
			guard grant.agent == agent, grant.thing == thing else { return grant }
			var changed = grant
			changed.rung = rung.rawValue
			return changed
		}
		snapshot = current
	}

	static func activityText(_ error: any Error) -> String {
		(error as? AccessPageError)?.message ?? "Couldn't load today's activity."
	}

	static func text(_ error: any Error) -> String {
		(error as? AccessPageError)?.message ?? "Couldn't load the page."
	}
}
