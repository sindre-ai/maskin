import MaskinCore
import SwiftUI

extension AppEnvironment {
	/// The routes behind the access page.
	@MainActor
	func accessPageRemote() -> URLSessionAccessPage {
		URLSessionAccessPage(
			baseURL: baseURL, clientSource: clientSource, credentials: auth.credentialsProvider)
	}
}

/// The one access page: pick an agent, see every thing it may use with its rung, change a rung.
/// The web page shows the same words.
struct AccessPageView: View {
	let environment: AppEnvironment
	@State private var store: AccessPageStore?
	@State private var target: AccessThing?
	@State private var confirmResumeAll = false
	@State private var flags: FeatureFlagStore?
	@State private var limitsOpen = false
	@State private var tab: Tab

	init(environment: AppEnvironment, initialTab: Tab = .agents) {
		self.environment = environment
		_tab = State(initialValue: initialTab)
	}

	enum Tab: String, CaseIterable, Identifiable {
		case agents = "Agents"
		case tools = "Tools"
		var id: String { rawValue }
	}

	var body: some View {
		Group {
			if let store {
				content(store)
			} else {
				ProgressView()
			}
		}
		.navigationTitle("Access")
		#if os(iOS)
			.navigationBarTitleDisplayMode(.inline)
		#endif
		.task {
			guard store == nil else { return }
			let made = AccessPageStore(remote: environment.accessPageRemote())
			store = made
			let flagStore = FeatureFlagStore(api: APIFeatureFlagsSource(client: environment.client))
			flags = flagStore
			await made.load()
			await flagStore.load()
		}
	}

	/// Activity today is behind the agent-activity flag. Off, the page looks as it did.
	private var activityOn: Bool { flags?.isEnabled(FeatureFlagID.agentActivity) == true }

	@ViewBuilder
	private func content(_ store: AccessPageStore) -> some View {
		switch store.phase {
		case .failed(let message):
			Text(message).foregroundStyle(.secondary).padding()
		case .idle, .loading:
			ProgressView()
		case .loaded:
			if store.agents.isEmpty {
				Text("No agents yet.").foregroundStyle(.secondary).padding()
			} else {
				list(store)
			}
		}
	}

	/// Stop and Resume. Person only: a caller who cannot edit sees the state, not the buttons.
	@ViewBuilder
	private func stopSection(_ store: AccessPageStore) -> some View {
		let agentName = store.selectedAgent?.name ?? "This agent"
		if let stop = store.workspaceStop {
			Section {
				Text("All agents are stopped. \(stop.who) stopped them on \(Self.when(stop)).")
					.fontWeight(.semibold)
				Text("They cannot write, send, spend or delete until someone presses Resume. Reading still works.")
					.font(.footnote).foregroundStyle(.secondary)
				if store.canEdit {
					Button("Resume all agents") { confirmResumeAll = true }
				}
			}
			if store.agentStop != nil {
				Section {
					Text("\(agentName) was also paused on its own. Resume all agents first.")
						.font(.footnote).foregroundStyle(.secondary)
				}
			}
		} else {
			if let stop = store.agentStop {
				Section {
					Text(Self.pausedLine(agentName: agentName, stop: stop))
						.fontWeight(.semibold)
					Text(Self.pauseHolds)
						.font(.footnote).foregroundStyle(.secondary)
					Text("Resume puts back every setting as it was. Nothing was changed.")
						.font(.footnote).foregroundStyle(.secondary)
					if store.canResumeAgent, let agent = store.selectedAgent {
						Button("Resume \(agent.name)") { Task { await store.resume(agent: agent) } }
					}
				}
			}
			if store.canEdit {
				Section {
					if store.agentStop == nil, let agent = store.selectedAgent {
						Button("Pause \(agent.name)", role: .destructive) {
							Task { await store.stop(agent: agent) }
						}
					}
					Button("Stop all agents", role: .destructive) { Task { await store.stop(agent: nil) } }
				} footer: {
					if store.agentStop == nil { Text(Self.pauseHolds) }
				}
			}
		}
	}

	/// The agent's name, with Stopped after a workspace Stop or Paused after its own Pause.
	private static func pickerLabel(agent: AccessAgent, store: AccessPageStore) -> String {
		if store.workspaceStop != nil { return "\(agent.name) (Stopped)" }
		return store.isStopped(agent) ? "\(agent.name) (Paused)" : agent.name
	}

	/// What Pause holds, the same line as the web page.
	static let pauseHolds =
		"Pause holds what leaves the company or changes things: sending, posting, writing, booking, spending and deleting. The agent keeps running, can still read and can save drafts. It does not stop token use: its triggers can still wake it. To stop its runs, use Pause on the agent page."

	/// Who paused the agent and when, or the reason when it paused itself. Same words as the web page.
	static func pausedLine(agentName: String, stop: AccessStop) -> String {
		if let reason = stop.reason, !reason.isEmpty {
			return "\(agentName) is paused. \(reason). Since \(when(stop))."
		}
		return "\(agentName) is paused. \(stop.who) paused it on \(when(stop))."
	}

	private static func when(_ stop: AccessStop) -> String {
		guard let date = stop.date else { return "" }
		return date.formatted(date: .abbreviated, time: .shortened)
	}

	private func list(_ store: AccessPageStore) -> some View {
		List {
			Section {
				Picker("Sections", selection: $tab) {
					ForEach(Tab.allCases) { Text($0.rawValue).tag($0) }
				}
				.pickerStyle(.segmented)
				Picker(
					"Agent",
					selection: Binding(
						get: { store.selectedAgent?.id ?? "" },
						set: { store.selectedAgentId = $0 })
				) {
					ForEach(store.agents) { agent in
						Text(Self.pickerLabel(agent: agent, store: store)).tag(agent.id)
					}
				}
			}
			stopSection(store)
			if tab == .tools {
				toolsSections(store)
			} else {
				agentsSections(store)
			}
			if !store.protections.isEmpty {
				protectionsSection(store)
			}
			if activityOn, tab == .agents {
				activitySection(store)
			}
			heldActionsSection(store)
		}
		.settingsListStyle()
		.refreshable {
			await store.load()
			if activityOn { await store.loadActivity() }
		}
		.task(id: ActivityKey(agent: store.selectedAgent?.id, on: activityOn)) {
			if activityOn { await store.loadActivity() }
		}
		.sheet(isPresented: $limitsOpen) {
			if let activity = store.selectedActivity {
				AgentLimitsSheet(store: store, activity: activity)
			}
		}
		.sheet(
			isPresented: Binding(
				get: { store.whoMayThing != nil }, set: { if !$0 { store.closeWhoMay() } })
		) {
			if let thing = store.whoMayThing { WhoMaySheetView(store: store, thing: thing) }
		}
		.confirmationDialog(
			"Resume all agents?", isPresented: $confirmResumeAll, titleVisibility: .visible
		) {
			Button("Resume all agents") { Task { await store.resume(agent: nil) } }
			Button("Cancel", role: .cancel) {}
		} message: {
			Text(
				"Every agent goes back to the rungs it had before the Stop. Agents paused on their own stay paused."
			)
		}
		.rungDialog(store: store, target: $target)
	}

	@ViewBuilder
	private func toolsSections(_ store: AccessPageStore) -> some View {
		Section {
			if store.allThings.isEmpty {
				Text("No tools yet. Connect one and what it can do shows up here.")
					.foregroundStyle(.secondary)
			}
			ForEach(store.allThings) { thing in
				NavigationLink {
					AccessToolView(store: store, thingId: thing.id)
				} label: {
					HStack {
						VStack(alignment: .leading, spacing: 2) {
							Text(thing.name)
							Text(Self.toolCountLine(thing.tools.count))
								.font(.footnote).foregroundStyle(.secondary)
							if let trust = thing.trust {
								Text(trust.label)
									.font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
							}
							if !thing.changedTools.isEmpty {
								Text("Changed since you approved it")
									.font(.footnote).foregroundStyle(.secondary)
							}
						}
						Spacer()
						if let grant = store.grant(of: thing) {
							Text(AccessRung(rawValue: grant.rung)?.label ?? grant.rung)
								.foregroundStyle(.secondary)
						} else {
							Text("\(store.selectedAgent?.name ?? "The agent") has no access to it yet.")
								.font(.footnote).foregroundStyle(.secondary)
						}
					}
				}
				.accessibilityLabel("Open \(thing.name)")
			}
		} header: {
			if !store.allThings.isEmpty { Text("\(store.allThings.count) tools") }
		}
	}

	/// "No tools listed", "1 tool" or "3 tools": the same words as the web page.
	static func toolCountLine(_ count: Int) -> String {
		count == 0 ? "No tools listed" : count == 1 ? "1 tool" : "\(count) tools"
	}

	@ViewBuilder
	private func agentsSections(_ store: AccessPageStore) -> some View {
		Section {
			if store.rows.isEmpty {
				Text("\(store.selectedAgent?.name ?? "This agent") has no connected tools to set.")
					.foregroundStyle(.secondary)
			}
			ForEach(store.rows) { thing in
				Button {
					target = thing
				} label: {
					HStack {
						VStack(alignment: .leading, spacing: 2) {
							Text(thing.name)
							if thing.hasGroupLevels {
								Text("Some actions here have their own level, set on the integration.")
									.font(.footnote).foregroundStyle(.secondary)
							}
							if store.narrowedBy(thing) > 0 {
								Text("Rules that narrow this: \(store.narrowedBy(thing))")
									.font(.footnote).foregroundStyle(.secondary)
							}
						}
						Spacer()
						Text(store.rung(of: thing).label).foregroundStyle(.secondary)
					}
				}
				.disabled(!store.canEdit)
				.accessibilityLabel(
					"Change what \(store.selectedAgent?.name ?? "the agent") may do with \(thing.name)")
				.swipeActions {
					Button("Who may") { Task { await store.openWhoMay(thing) } }
				}
				.accessibilityAction(named: "Who may use \(thing.name)") {
					Task { await store.openWhoMay(thing) }
				}
			}
		} footer: {
			Text(
				store.canEdit
					? "Applies to sessions that start after you change it."
					: "Only a person who is an admin or owner can change this.")
		}
		if let error = store.actionError {
			Section { Text(error).foregroundStyle(.red) }
		}
		Section {
			ForEach(store.floors) { floor in Text(floor.name) }
		} header: {
			Text("Always asks, whatever the rung")
		} footer: {
			Text("These stay with a person. No rung lifts them.")
		}
	}

	/// Re-runs the read when the picker moves or the flag turns on.
	private struct ActivityKey: Equatable {
		var agent: String?
		var on: Bool
	}

	/// What the selected agent did today against its caps, the calls that wait with a Cancel, and
	/// the one Limits dialog. Ids, kinds and counts only. The same words as the web section.
	@ViewBuilder
	private func activitySection(_ store: AccessPageStore) -> some View {
		Section {
			if let activity = store.selectedActivity {
				if activity.paused {
					Text("Paused. Nothing goes out until it is resumed.").fontWeight(.medium)
				}
				if activity.isQuiet {
					Text("Nothing sent or spent today.").foregroundStyle(.secondary)
				} else {
					ForEach(activity.counts) { count in
						LabeledContent(count.title) { Text(count.text).monospacedDigit() }
					}
					LabeledContent("Spend") { Text(activity.spend.text).monospacedDigit() }
				}
				if !activity.waiting.isEmpty {
					ForEach(activity.waiting) { call in
						VStack(alignment: .leading, spacing: 6) {
							Text(call.title)
							Text(call.statusLine).font(.footnote).foregroundStyle(.secondary)
							if let cause = call.askCause {
								Text(cause).font(.footnote).foregroundStyle(.secondary)
							}
							if call.canCancel {
								Button("Cancel it") { Task { await store.cancelWaiting(call) } }
									.buttonStyle(.bordered)
							}
						}
					}
				}
				Text(activity.windowSentence).font(.footnote).foregroundStyle(.secondary)
				if store.canEdit {
					Button("Limits") {
						store.clearLimitsError()
						limitsOpen = true
					}
				}
			} else if let message = store.activityError {
				Text(message).foregroundStyle(.secondary)
				Button("Try again") { Task { await store.loadActivity() } }
			} else {
				ProgressView()
			}
		} header: {
			Text("Activity today")
		}
	}

	private func heldActionsSection(_ store: AccessPageStore) -> some View {
		Section {
			if store.heldActions.isEmpty {
				VStack(alignment: .leading, spacing: 4) {
					Text("Nothing held")
					Text("Actions that wait to go out show up here.")
						.font(.footnote)
				}
				.foregroundStyle(.secondary)
			}
			ForEach(store.heldActions) { action in
				VStack(alignment: .leading, spacing: 6) {
					Text(action.title)
					Text(action.statusLine).font(.footnote).foregroundStyle(.secondary)
					if action.canCancel {
						Button("Cancel it") { Task { await store.tap(.cancel, on: action) } }
							.buttonStyle(.bordered)
					}
					if action.canMarkWrong {
						Button("Mark wrong") { Task { await store.tap(.markWrong, on: action) } }
							.buttonStyle(.bordered)
					}
				}
			}
		} header: {
			Text("Held actions")
		} footer: {
			Text("Actions that wait to go out, and what settled in the last 7 days.")
		}
	}

	private func protectionsSection(_ store: AccessPageStore) -> some View {
		Section {
			ForEach(store.protections) { item in
				if let words = item.words {
					Toggle(
						isOn: Binding(
							get: { item.isOn },
							set: { on in Task { await store.setProtection(item, on: on) } })
					) {
						VStack(alignment: .leading, spacing: 2) {
							Text(words.name)
							Text(words.line).font(.footnote).foregroundStyle(.secondary)
							Text(Self.status(item)).font(.footnote).foregroundStyle(.secondary)
						}
					}
					.disabled(item.locked && item.isOn)
					.accessibilityLabel("Switch \(words.name)")
				}
			}
			Button("Turn all on") { Task { await store.turnAllProtectionsOn() } }
				.disabled(store.protections.allSatisfy(\.isOn))
		} header: {
			Text("New protections")
		} footer: {
			Text("Each one starts by counting only: it stops nothing yet. Turn one on when the count looks right.")
		}
	}

	private static func status(_ item: AccessProtection) -> String {
		if item.isOn {
			return item.locked
				? "On from the start. It cannot change what runs today, so there is no switch back."
				: "On. It stops calls now."
		}
		var text = "Counting only. \(item.wouldHaveStopped30Days) calls in the last 30 days would have been stopped."
		if let date = decideByLabel(item.decideBy) { text += " Decide by \(date)." }
		return text
	}

	private static func decideByLabel(_ iso: String?) -> String? {
		guard let iso else { return nil }
		let withFraction = ISO8601DateFormatter()
		withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
		guard let date = withFraction.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else {
			return nil
		}
		return date.formatted(date: .abbreviated, time: .omitted)
	}
}

extension View {
	/// The ladder choices for one thing: pick a rung, and the store saves it.
	fileprivate func rungDialog(store: AccessPageStore, target: Binding<AccessThing?>) -> some View {
		confirmationDialog(
			target.wrappedValue.map {
				"How far \(store.selectedAgent?.name ?? "the agent") goes with \($0.name)"
			} ?? "Access",
			isPresented: Binding(get: { target.wrappedValue != nil }, set: { if !$0 { target.wrappedValue = nil } }),
			titleVisibility: .visible, presenting: target.wrappedValue
		) { thing in
			ForEach(thing.choices, id: \.self) { rung in
				Button(rung.label) { Task { await store.set(rung, for: thing) } }
			}
		} message: { thing in
			Text(thing.choices.map { "\($0.label): \($0.line)" }.joined(separator: "\n"))
		}
	}
}

/// One tool: its rung for the picked agent, the scope and caps on it, and each tool it names with
/// its tag and rung. The web tool page shows the same words.
struct AccessToolView: View {
	let store: AccessPageStore
	let thingId: String
	@State private var target: AccessThing?
	@State private var liftTarget: AccessThing?

	var body: some View {
		Group {
			if let thing = store.thing(id: thingId) {
				page(thing)
			} else {
				Text("This tool is no longer listed.").foregroundStyle(.secondary).padding()
			}
		}
		.navigationTitle(store.thing(id: thingId)?.name ?? "Tool")
		#if os(iOS)
			.navigationBarTitleDisplayMode(.inline)
		#endif
		.confirmationDialog(
			"Lift the flag?",
			isPresented: Binding(
				get: { liftTarget != nil }, set: { if !$0 { liftTarget = nil } }),
			titleVisibility: .visible, presenting: liftTarget
		) { thing in
			Button("Lift the flag", role: .destructive) {
				Task { await store.liftToolFlag(of: thing) }
			}
		} message: { _ in
			Text(
				"Lifting the flag lets agents use this tool server again. A flag is raised when something looked wrong. Lift it only if you checked."
			)
		}
	}

	private func page(_ thing: AccessThing) -> some View {
		let grant = store.grant(of: thing)
		let agent = store.selectedAgent?.name ?? "The agent"
		return List {
			Section {
				if let grant, let rung = AccessRung(rawValue: grant.rung) {
					LabeledContent(rung.label) { Text(rung.line).font(.footnote).foregroundStyle(.secondary) }
					Button("Change") { target = thing }
						.disabled(!store.canEdit)
						.accessibilityLabel("Change what \(agent) may do with \(thing.name)")
				} else {
					Text("\(agent) has no access to it yet.").foregroundStyle(.secondary)
				}
			}
			if let trust = thing.trust {
				Section("Trust") {
					Text(trust.label).font(.body.weight(.semibold))
					if trust.trustedBy != nil || trust.trustedAt != nil {
						Text("Trusted by \(trust.trustedBy ?? "a person") on \(Self.shortDate(trust.trustedAt) ?? "an earlier date").")
							.font(.footnote).foregroundStyle(.secondary)
					} else {
						Text("Nobody has trusted this tool server yet.")
							.font(.footnote).foregroundStyle(.secondary)
					}
					if trust.declared {
						Text(
							"This server runs inside the agent, so it is trusted by its exact command. Maskin declares that and cannot pause a single tool."
						).font(.footnote).foregroundStyle(.secondary)
					}
					if trust.unpinned {
						Text(
							"Its command has no exact version, so it would be a different program each time. Pin a version in its command to trust it."
						).font(.footnote).foregroundStyle(.secondary)
					}
					if !trust.flaggedTools.isEmpty {
						Text("Flagged: \(Self.changedNames(trust.flaggedTools))")
							.font(.footnote).foregroundStyle(.secondary)
					}
					if trust.state == "unknown" && !trust.unpinned {
						Button("Trust this tool server") {
							Task { await store.trustToolServer(of: thing) }
						}
						.disabled(!store.canEdit)
					}
					if trust.state == "trusted" || trust.state == "changed" {
						Button("Flag it") {
							Task { await store.flagToolServer(of: thing) }
						}
						.disabled(!store.canEdit)
					}
					if trust.state == "flagged" {
						Button("Lift the flag") { liftTarget = thing }
							.disabled(!store.canEdit)
					}
				}
			}
			if !thing.changedTools.isEmpty || !(thing.trust?.newTools.isEmpty ?? true) {
				Section {
					Text("Changed since you approved it")
					Text("What changed: \(Self.changedNames(store.changedTools(of: thing) + (thing.trust?.newTools ?? [])))")
						.font(.footnote).foregroundStyle(.secondary)
					Text(
						"These tools are paused for every agent, whatever their access, until you approve them. The other tools of this server keep running."
					).font(.footnote).foregroundStyle(.secondary)
					Button("Approve the change") {
						Task { await store.approveToolChanges(of: thing) }
					}
					.disabled(!store.canEdit)
				}
			}
			Section("Scope and caps") {
				if let grant, !grant.limits.isEmpty {
					ForEach(Array(grant.limits.enumerated()), id: \.offset) { _, limit in Text(limit.line) }
				} else {
					Text("No rule narrows this.").foregroundStyle(.secondary)
				}
			}
			Section("What it can do") {
				if thing.tools.isEmpty {
					Text("No tools are listed for this one.").foregroundStyle(.secondary)
				}
				ForEach(store.tools(of: thing)) { tool in
					HStack {
						VStack(alignment: .leading, spacing: 2) {
							Text(tool.plainName)
							Text(Self.detail(tool, in: thing)).font(.footnote).foregroundStyle(.secondary)
						}
						Spacer()
						if let rung = store.rung(of: tool, in: thing) {
							Text(rung.label).foregroundStyle(.secondary)
						}
					}
				}
			}
			if let error = store.actionError {
				Section { Text(error).foregroundStyle(.red) }
			}
		}
		.settingsListStyle()
		.rungDialog(store: store, target: $target)
	}

	/// The date a server was trusted, as "1 Jan 2027". Nil when the text is not a date.
	static func shortDate(_ iso: String?) -> String? {
		guard let iso else { return nil }
		let withFraction = ISO8601DateFormatter()
		withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
		guard let date = withFraction.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else {
			return nil
		}
		return date.formatted(date: .abbreviated, time: .omitted)
	}

	/// "Delete report, Get report": the changed tools' names read aloud, as on the web page.
	static func changedNames(_ names: [String]) -> String {
		names.map { AccessTool.plainName(of: $0) }.joined(separator: ", ")
	}

	/// "Sends · Posts": the tag, then the group it sits in.
	static func detail(_ tool: AccessTool, in thing: AccessThing) -> String {
		var parts = [tool.tagValue?.label ?? tool.tag]
		if let key = tool.group, let label = thing.groups.first(where: { $0.key == key })?.label {
			parts.append(label)
		}
		return parts.joined(separator: " · ")
	}
}

/// The one Limits dialog: send cap, spend cap and cancel window of one agent. Person only. A field
/// left at the workspace default is sent as null, as on the web.
struct AgentLimitsSheet: View {
	let store: AccessPageStore
	let activity: AgentActivityToday
	@Environment(\.dismiss) private var dismiss
	@State private var draft: AgentLimitsDraft
	@State private var saving = false

	init(store: AccessPageStore, activity: AgentActivityToday) {
		self.store = store
		self.activity = activity
		_draft = State(initialValue: AgentLimitsDraft(activity.set))
	}

	var body: some View {
		NavigationStack {
			Form {
				Section {
					Picker("Sends a day", selection: $draft.sendCap) {
						Text("Workspace default").tag(Int?.none)
						ForEach(AgentLimitChoices.sendCaps, id: \.self) { n in
							Text(AgentLimitChoices.sendCapLabel(n)).tag(Int?.some(n))
						}
					}
					Picker("Spend a day", selection: $draft.spendCap) {
						Text("Workspace default").tag(SpendCapChoice?.none)
						ForEach(AgentLimitChoices.spendCaps, id: \.self) { choice in
							Text(AgentLimitChoices.spendCapLabel(choice)).tag(SpendCapChoice?.some(choice))
						}
					}
					Picker("Time to cancel", selection: $draft.cancelWindowMinutes) {
						Text("Workspace default").tag(Int?.none)
						ForEach(AgentLimitChoices.cancelWindows, id: \.self) { n in
							Text(AgentLimitChoices.minutes(n)).tag(Int?.some(n))
						}
					}
				} footer: {
					Text(
						"How much this agent may send and spend in a day, and how long a call waits before it goes out. A call that already waits keeps its time. The new time applies to the next one."
					)
				}
				if let message = store.limitsError {
					Section { Text(message).foregroundStyle(.red) }
				}
			}
			.navigationTitle("Limits")
			#if os(iOS)
				.navigationBarTitleDisplayMode(.inline)
			#endif
			.toolbar {
				ToolbarItem(placement: .cancellationAction) {
					Button("Cancel") { dismiss() }
				}
				ToolbarItem(placement: .confirmationAction) {
					Button(saving ? "Saving…" : "Save limits") {
						saving = true
						Task {
							let saved = await store.setLimits(draft)
							saving = false
							if saved { dismiss() }
						}
					}
					.disabled(saving)
				}
			}
		}
	}
}
