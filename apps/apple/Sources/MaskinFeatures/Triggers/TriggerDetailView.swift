import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// One trigger: what fires it, who runs it, the prompt, and the fields that can be edited here.
struct TriggerDetailView: View {
	@Bindable var store: TriggerDetailStore
	@State private var confirmDelete = false

	var body: some View {
		Form {
			Section {
				Toggle(
					"Enabled",
					isOn: Binding(
						get: { store.trigger.enabled }, set: { on in Task { await store.setEnabled(on) } }))
				if let label = store.backoffLabel() {
					Label(label, systemImage: "pause.circle")
						.foregroundStyle(MaskinColor.warning)
				}
			} footer: {
				if store.backoffLabel() != nil {
					// Skipped ticks make a next-run time misleading, so the row above says it instead.
					EmptyView()
				} else if let next = store.nextRun() {
					// `next` is an absolute instant, so the system formatter shows it in the viewer's zone.
					Text(L10n.tr("Next run {{date}} your time", ["date": UIFormat.date(next, date: .abbreviated, time: .shortened)]))
				} else if !store.trigger.enabled {
					Text("Off. This trigger won't fire until you turn it on.")
				}
			}
			Section("Name") {
				TextField("Name", text: $store.edit.name)
			}
			Section("When") {
				switch store.trigger.kind {
				case .cron:
					if store.edit.schedule != nil {
						ScheduleEditor(
							schedule: Binding(
								get: { store.edit.schedule ?? CronSchedule() },
								set: { store.edit.schedule = $0 }))
					} else {
						LabeledContent("Schedule", value: store.trigger.cronExpression ?? L10n.tr("Custom"))
						Text("This schedule uses cron syntax the app can't edit. Change it on the web.")
							.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					}
				default:
					LabeledContent(store.trigger.kind.label) {
						Text(store.trigger.summary).multilineTextAlignment(.trailing)
					}
					Text("Edit this rule on the web.")
						.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
				}
			}
			Section("Runs") {
				Picker("Agent", selection: $store.edit.targetActorID) {
					if !store.directory.agents.contains(where: { $0.id == store.edit.targetActorID }) {
						Text(store.directory.name(store.edit.targetActorID) ?? L10n.tr("Unknown agent"))
							.tag(store.edit.targetActorID)
					}
					ForEach(store.directory.agents) { Text($0.name).tag($0.id) }
				}
				TextField("What should the agent do?", text: $store.edit.actionPrompt, axis: .vertical)
					.lineLimit(3...12)
			}
			if store.trigger.kind == .event {
				Section("Reads as") {
					Text(L10n.tr("{{summary}}, run {{agent}}.", ["summary": store.trigger.summary, "agent": store.agentName]))
						.maskinText(.subhead).foregroundStyle(MaskinColor.ink2)
				}
			}
			if let error = store.error {
				Section { FormError(error) }
			}
			Section {
				Button("Delete trigger", role: .destructive) { confirmDelete = true }
			}
		}
		.navigationTitle(store.trigger.name)
		#if os(iOS)
		.navigationBarTitleDisplayMode(.inline)
		#endif
		.toolbar {
			if store.isDirty {
				ToolbarItem(placement: .cancellationAction) {
					Button("Discard") { store.discardChanges() }
				}
			}
			ToolbarItem(placement: .confirmationAction) {
				Button("Save") { Task { await store.save() } }.disabled(!store.canSave)
			}
		}
		.overlay { if store.isSaving { ProgressView() } }
		.confirmationDialog(
			"Delete trigger?", isPresented: $confirmDelete, titleVisibility: .visible
		) {
			Button("Delete trigger", role: .destructive) { Task { await store.delete() } }
		} message: {
			Text("The flow keeps running by hand.")
		}
		.task { await store.start() }
		.onDisappear { store.stop() }
	}
}
