import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Integrations › Add tool server (v3): a name, a URL and an optional key. A new server reaches
/// no agent until a person grants it.
struct AddToolServerView: View {
	@State private var store: AddToolServerStore
	@Environment(\.dismiss) private var dismiss
	let onAdded: () -> Void

	init(store: AddToolServerStore, onAdded: @escaping () -> Void) {
		_store = State(initialValue: store)
		self.onAdded = onAdded
	}

	var body: some View {
		WorkspacePage(title: L10n.tr("Add tool server")) {
			PageGroupLabel(text: L10n.tr("Name"))
			PageTextField(title: "linear-mcp", text: $store.draft.name)
			PageGroupLabel(text: L10n.tr("URL"))
			PageTextField(title: "https://mcp.example.com/mcp", text: $store.draft.url, isURL: true)
			PageGroupLabel(text: L10n.tr("Key (optional)"))
			PageTextField(title: L10n.tr("Bearer key"), text: $store.draft.key, mono: true, isURL: true, secure: true)
			PageFootnote(
				text: L10n.tr(
						"The key is stored encrypted and never shown again. No agent can use the server until you give it access."
					))
			if let problem = store.draft.keyProblem { FormError(problem) }
			if let error = store.error { FormError(error) }
			Button("Add server") {
				Task {
					await store.save()
					if store.didAdd {
						onAdded()
						dismiss()
					}
				}
			}
			.buttonStyle(.primaryAction)
			.disabled(!store.canSave)
		}
		.overlay { if store.isSaving { ProgressView() } }
	}
}

/// Connect a provider that takes a pasted key (PostHog): one field, stored encrypted, never shown again.
struct ConnectWithKeyView: View {
	@State private var store: ConnectWithKeyStore
	@Environment(\.dismiss) private var dismiss
	let onConnected: () -> Void

	init(store: ConnectWithKeyStore, onConnected: @escaping () -> Void) {
		_store = State(initialValue: store)
		self.onConnected = onConnected
	}

	var body: some View {
		WorkspacePage(title: L10n.tr("Connect {{name}}", ["name": store.providerName])) {
			PageGroupLabel(text: L10n.tr("{{name}} key", ["name": store.providerName]))
			PageTextField(title: L10n.tr("Paste your key"), text: $store.key, mono: true, isURL: true, secure: true)
			PageFootnote(text: L10n.tr("The key is stored encrypted and never shown again."))
			if store.takesProject {
				PageGroupLabel(text: L10n.tr("Project id (optional)"))
				PageTextField(title: L10n.tr("For example 12345"), text: $store.projectID, mono: true)
				PageFootnote(
					text: store.projectIDIsValid
						? L10n.tr(
							"Agents start in this project. Leave it empty to use the one PostHog picks. You can find the number in the PostHog address after /project/."
						)
						: L10n.tr("The project id is a number, like 12345."))
			}
			if let error = store.error { FormError(error) }
			Button("Connect") {
				Task {
					await store.save()
					if store.didConnect {
						onConnected()
						dismiss()
					}
				}
			}
			.buttonStyle(.primaryAction)
			.disabled(!store.canSave)
		}
		.overlay { if store.isSaving { ProgressView() } }
	}
}

/// Integrations › Import from Claude (v3): the Claude subscriptions agents run on. Importing a
/// subscription needs the credentials file from a computer, so the page says so and stops there.
struct ClaudeAccountView: View {
	@State private var store: ClaudeAccountStore

	init(store: ClaudeAccountStore) {
		_store = State(initialValue: store)
	}

	var body: some View {
		WorkspacePage(title: L10n.tr("Import from Claude")) {
			switch store.phase {
			case .loaded(let status):
				if status.slots.isEmpty {
					PageStatus(text: L10n.tr("No Claude subscription is connected."))
				} else {
					PageGroupLabel(text: L10n.tr("Account"))
					PageCard(rows: status.slots.map(row))
				}
				PageFootnote(
					text: L10n.tr(
						"Agents run on your Claude plan, so their work does not draw on credits. Importing needs the Claude sign-in from a computer."
					))
			case .failed(let message): PageStatus(text: message)
			default: PageStatus(text: L10n.tr("Loading your Claude account"))
			}
		}
		.task { await store.load() }
		.refreshable { await store.load() }
	}

	private func row(_ slot: ClaudeSlot) -> PageRowModel {
		PageRowModel(
			id: slot.id, title: slot.title,
			subtitle: slot.nickname?.isEmpty == false ? slot.planLabel : nil,
			accessory: .state(
				slot.isFailing
					? PageState(L10n.tr("Needs attention"), .notice) : PageState(L10n.tr("Connected"), .active)))
	}
}
