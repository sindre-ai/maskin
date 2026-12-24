import MaskinAPI
import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Triggers (1C), pushed from the profile sheet: what starts a flow on its own. Each row has a
/// switch (pause or resume) and opens its detail. "New trigger" opens the form sheet.
struct TriggersPage: View {
	let environment: AppEnvironment
	let workspaceID: String
	@State private var store: TriggersStore
	@State private var selected: String?
	@State private var showNew = false

	init(environment: AppEnvironment, workspaceID: String) {
		self.environment = environment
		self.workspaceID = workspaceID
		_store = State(
			initialValue: TriggersStore(
				api: APITriggersSource(client: environment.client, workspaceID: workspaceID),
				events: environment.events, cache: environment.snapshotCache))
	}

	var body: some View {
		WorkspacePage(title: L10n.tr("Triggers")) {
			if let notice = store.notice {
				FormError(notice).onTapGesture { store.notice = nil }
			}
			if store.triggers.isEmpty {
				switch store.phase {
				case .failed(let message): PageStatus(text: message)
				case .loaded: PageStatus(text: L10n.tr("No triggers. Add one to start this flow on its own."))
				default: PageStatus(text: L10n.tr("Loading triggers"))
				}
			} else {
				PageCard(rows: store.triggers.map(row))
				PageFootnote(text: L10n.tr("A trigger starts a flow on its own. Pause one and the flow keeps running by hand."))
			}
			Button("New trigger") { showNew = true }.buttonStyle(.primaryAction)
		}
		.navigationDestination(item: $selected) { id in
			if let trigger = store.trigger(id: id) {
				TriggerDetailPage(
					environment: environment, workspaceID: workspaceID, trigger: trigger, list: store,
					onGone: { selected = nil })
			}
		}
		.sheet(isPresented: $showNew) {
			NewTriggerSheet(store: store) { created in selected = created.id }
		}
		.task { await store.start() }
		.refreshable { await store.refresh() }
		.onDisappear { store.stop() }
	}

	private func row(_ trigger: Trigger) -> PageRowModel {
		PageRowModel(
			id: trigger.id, title: trigger.name,
			subtitle: [WorkspacePageState.triggerSubtitle(trigger), store.agentName(for: trigger)]
				.filter { !$0.isEmpty }.joined(separator: " · "),
			accessory: .toggle(
				isOn: trigger.enabled, set: { on in Task { await store.setEnabled(trigger.id, on) } }),
			action: { selected = trigger.id })
	}
}

/// One trigger (1C detail): When, Then and the last three runs, with pause or resume and delete.
struct TriggerDetailPage: View {
	@State private var store: TriggerDetailStore
	@State private var confirmDelete = false
	@Environment(\.dismiss) private var dismiss
	let onGone: () -> Void

	init(
		environment: AppEnvironment, workspaceID: String, trigger: Trigger, list: TriggersStore,
		onGone: @escaping () -> Void
	) {
		let detail = TriggerDetailStore(
			trigger: trigger, directory: list.directory,
			api: APITriggersSource(client: environment.client, workspaceID: workspaceID),
			events: environment.events)
		detail.onSaved = { [list] saved in list.replace(saved) }
		detail.onDeleted = { [list] _ in Task { await list.refresh() } }
		_store = State(initialValue: detail)
		self.onGone = onGone
	}

	var body: some View {
		WorkspacePage(title: store.trigger.name) {
			PageGroupLabel(text: L10n.tr("When"))
			PageCard(rows: [
				PageRowModel(
					id: "when", title: store.trigger.kind.label,
					subtitle: [store.trigger.summary, lastFired].compactMap { $0 }.joined(separator: "\n"),
					accessory: .state(WorkspacePageState.trigger(enabled: store.trigger.enabled)))
			])
			if store.trigger.kind == .event {
				PageGroupLabel(text: L10n.tr("Reads as"))
				PageCard(rows: [
					PageRowModel(
						id: "reads",
						title: L10n.tr(
							"{{summary}}, run {{agent}}.",
							["summary": store.trigger.summary, "agent": store.agentName]))
				])
			}
			if store.trigger.kind != .cron {
				PageGroupLabel(text: L10n.tr("Filters"))
				let filters = TriggerDescriber.filters(
					config: store.trigger.config, name: { store.directory.name($0) })
				if filters.isEmpty {
					PageStatus(text: L10n.tr("No filters. Every matching event runs this trigger."))
				} else {
					PageCard(rows: filters.map { PageRowModel(id: $0.id, title: $0.label, subtitle: $0.value) })
				}
				PageFootnote(text: L10n.tr("Edit this rule on the web."))
			}
			PageGroupLabel(text: L10n.tr("Then"))
			PageCard(rows: [
				PageRowModel(
					id: "then", title: store.agentName,
					subtitle: store.trigger.actionPrompt.isEmpty ? nil : store.trigger.actionPrompt)
			])
			PageGroupLabel(text: L10n.tr("Recent runs"))
			if store.runs.isEmpty {
				PageStatus(text: L10n.tr("No runs yet."))
			} else {
				PageCard(rows: store.runs.map(runRow))
			}
			if let error = store.error { FormError(error) }
			Button(store.trigger.enabled ? L10n.tr("Pause") : L10n.tr("Resume")) {
				Task { await store.setEnabled(!store.trigger.enabled) }
			}
			.buttonStyle(.primaryAction)
			Button("Delete trigger", role: .destructive) { confirmDelete = true }
				.buttonStyle(.secondaryAction)
		}
		.confirmationDialog("Delete trigger?", isPresented: $confirmDelete, titleVisibility: .visible) {
			Button("Delete trigger", role: .destructive) { Task { await store.delete() } }
		} message: {
			Text("The flow keeps running by hand.")
		}
		.onChange(of: store.isDeleted) { _, gone in if gone { onGone() } }
		.task { await store.start() }
		.onDisappear { store.stop() }
	}

	/// "Last fired Yesterday 14:02", from the newest run.
	private var lastFired: String? {
		guard let at = store.runs.first?.at else { return nil }
		return L10n.tr("Last fired {{date}}", ["date": UIFormat.date(at, date: .abbreviated, time: .shortened)])
	}

	private func runRow(_ run: TriggerRun) -> PageRowModel {
		let state: PageState =
			switch run.outcome {
			case .ok: PageState(L10n.tr("Done"), .active)
			case .failed: PageState(L10n.tr("Failed"), .muted)
			case .running: PageState(L10n.tr("Running"), .plain)
			}
		return PageRowModel(
			id: run.id, title: run.at.map { UIFormat.date($0, date: .abbreviated, time: .shortened) } ?? L10n.tr("Run"),
			accessory: .state(state))
	}
}
