import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

struct WorkspaceSettingsView: View {
	@Environment(\.dismiss) private var dismiss
	@State private var store: WorkspaceSettingsStore
	@State private var name: String
	@State private var newName = ""
	/// Nil without a workspace: there is nothing to switch.
	let general: GeneralSettingsStore?
	/// The person's language choice (Device, Danish or English), saved on the person.
	let language: LanguageSettingsStore?
	let workspaceId: String
	let currentName: String
	let role: MemberRole

	init(
		store: WorkspaceSettingsStore, general: GeneralSettingsStore? = nil,
		language: LanguageSettingsStore? = nil, workspaceId: String,
		currentName: String, role: MemberRole
	) {
		self.language = language
		_store = State(initialValue: store)
		self.general = general
		_name = State(initialValue: currentName)
		self.workspaceId = workspaceId
		self.currentName = currentName
		self.role = role
	}

	var body: some View {
		Form {
			Section {
				if role.canManage {
					TextField("Workspace name", text: $name).submitLabel(.done)
					Button("Save name") {
						Task { await store.rename(workspaceId: workspaceId, to: name) }
					}
					.disabled(!store.canRename(to: name, current: currentName, role: role))
				} else {
					Text(currentName).foregroundStyle(MaskinColor.ink)
				}
			} header: {
				Text("Name")
			} footer: {
				if !role.canManage { Text("Only a workspace admin can rename it.") }
			}
			Section {
				TextField("New workspace name", text: $newName).submitLabel(.done)
				Button("Create and switch") {
					Task { if await store.create(name: newName) { dismiss() } }
				}
				.disabled(
					WorkspaceSettingsStore.normalized(newName).isEmpty || store.isWorking)
			} header: {
				Text("New workspace")
			} footer: {
				Text("You'll be the owner and the app switches to it.")
			}
			if let language { LanguageSection(store: language) }
			if let general {
				GeneralSwitches(store: general)
			}
			if let error = store.error {
				Section { FormError(error) }
			}
		}
		.navigationTitle("Workspace")
		#if os(iOS)
			.navigationBarTitleDisplayMode(.inline)
		#endif
		.overlay { if store.isWorking { ProgressView() } }
	}
}

/// The web's Settings > General switches, same names and wording: the default workspace, then
/// Privacy and data.
private struct GeneralSwitches: View {
	let store: GeneralSettingsStore

	var body: some View {
		Section("Default workspace") {
			row(
				"Make this my default workspace",
				"Your agents and connected tools treat it as the workspace to use when you don't name one. Only one workspace can be your default; picking another replaces it.",
				isOn: Binding(get: { store.isDefault }, set: { on in Task { await store.setDefault(on) } }),
				enabled: true)
		}
		Section {
			row(
				"Share product usage with Maskin",
				"Shares which features you use and how many agent runs happen, with your name and email unless Anonymize is on. The Maskin team sees it. It never includes the content of your work.",
				isOn: Binding(get: { store.shareUsage }, set: { on in Task { await store.setShareUsage(on) } }),
				enabled: store.canWritePrivacy)
			row(
				"Anonymize this workspace",
				"Leaves your name and email out of usage data.",
				isOn: Binding(get: { store.anonymize }, set: { on in Task { await store.setAnonymize(on) } }),
				enabled: store.canWritePrivacy)
		} header: {
			Text("Privacy and data")
		} footer: {
			Text("Helps the Maskin team see how Maskin is used. The content of your work is never included.")
		}
		if let error = store.error {
			Section { FormError(error) }
		}
	}

	private func row(
		_ title: LocalizedStringKey, _ detail: LocalizedStringKey, isOn: Binding<Bool>, enabled: Bool
	) -> some View {
		Toggle(isOn: isOn) {
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text(title)
				Text(detail).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
			}
		}
		.disabled(!enabled || store.isSaving)
		.frame(minHeight: MaskinSpace.touchMin)
	}
}

/// The web's Settings > General language row: Device (default), Danish or English. The pick is
/// saved on the person, so the web shows the same one.
private struct LanguageSection: View {
	let store: LanguageSettingsStore

	var body: some View {
		// Read here so the labels are built again when the language changes.
		let _ = store.language.language
		Section {
			Picker(
				selection: Binding(
					get: { store.choice }, set: { choice in Task { await store.choose(choice) } })
			) {
				ForEach(LanguageChoice.allCases, id: \.self) { choice in
					Text(Self.label(choice)).tag(choice)
				}
			} label: {
				Text(L10n.tr("language.label"))
			}
			.disabled(store.isSaving)
			.frame(minHeight: MaskinSpace.touchMin)
			if store.failed { FormError(L10n.tr("error.saveFailed")) }
		} header: {
			Text(L10n.tr("language.label"))
		} footer: {
			Text(
				L10n.tr(
					"language.description", ["deviceKind": L10n.tr("settings.language.deviceKind")]))
		}
	}

	static func label(_ choice: LanguageChoice) -> String {
		switch choice {
		case .device: return L10n.tr("language.choice.device")
		case .danish: return L10n.tr("language.choice.danish")
		case .english: return L10n.tr("language.choice.english")
		}
	}
}
