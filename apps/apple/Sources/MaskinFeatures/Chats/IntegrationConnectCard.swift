import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// An agent's ask to connect a provider (the web's `IntegrationConnectCard`). It is the same
/// connect Settings → Integrations offers: OAuth providers connect in the system sign-in sheet,
/// key providers on a form, and the rest say they are set up from a computer. Status is read live rather than stored on the
/// message, so the card turns to "Connected" by itself and a scrolled-back chat never shows a
/// stale Connect button.
struct IntegrationConnectCard: View {
	let request: IntegrationConnectRequest

	@Environment(\.scenePhase) private var scenePhase
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@State private var ownStore: IntegrationsStore?
	@State private var keyForm: ConnectWithKeyStore?
	/// A store shared with the caller (an intro's tool rows load one list for all of them).
	var sharedStore: IntegrationsStore?

	init(request: IntegrationConnectRequest, store: IntegrationsStore? = nil) {
		self.request = request
		self.sharedStore = store
	}

	private var store: IntegrationsStore? { sharedStore ?? ownStore }

	var body: some View {
		Group {
			// A request always draws a card: if the provider list has not loaded (or failed), the
			// name falls back to the store's built-in one and the card offers a retry.
			if let store {
				let name = store.connectName(request.provider)
				let reconnect = store.needsReconnect(request.provider)
				let connectTitle =
					reconnect ? L10n.tr("Reconnect {{name}}", ["name": name]) : L10n.tr("Connect {{name}}", ["name": name])
				VStack(alignment: .leading, spacing: MaskinSpace.s6) {
					if store.isConnected(request.provider) {
						RequestCardSettled(symbol: "checkmark.circle.fill", text: L10n.tr("{{name}} is connected.", ["name": name]))
					} else {
						Text(connectTitle)
							.maskinText(.headline).foregroundStyle(MaskinColor.ink)
						if case .failed(let message) = store.phase {
							Text(message).maskinText(.caption).foregroundStyle(MaskinColor.ink3)
						}
						if let error = store.actionError { Text(error).maskinText(.caption).foregroundStyle(MaskinColor.ink3) }
						if let notice = store.connectNotice, notice.kind != .success {
							Text(notice.text).maskinText(.caption).foregroundStyle(MaskinColor.ink3)
						}
						if !store.canManage {
							Text("Only owners and admins can connect an integration.")
								.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
						} else {
							RequestCardButton(
								title: store.connectPhase.provider == request.provider ? L10n.tr("Connecting…") : connectTitle,
								primary: true,
								disabled: store.isConnectInFlight || !store.canStartConnect(request.provider)
							) { connect(request.provider, store) }
							if case .failed = store.phase {
								RequestCardButton(title: "Try again") { Task { await store.load() } }
							}
						}
					}
				}
				.requestCardFrame()
			} else if runtime != nil {
				// Before the store exists the body must still draw something: SwiftUI never runs
				// `.task` on an empty view, so with nothing here `prepare()` would never run and the
				// card would never appear (a Connect card in a chat drew nothing at all).
				ProgressView()
					.frame(maxWidth: .infinity)
					.accessibilityLabel("Loading")
					.requestCardFrame()
			}
		}
		.task { await prepare() }
		.ownAppSheet(store: store, providerID: request.provider) { prompt in
			runtime.flatMap { SettingsServices(environment: $0.environment).ownAppStore(prompt: prompt) }
		}
		.sheet(item: $keyForm) { form in
			NavigationStack {
				ConnectWithKeyView(store: form) { if let store { Task { await store.load() } } }
			}
		}
		// Back in the app: pick up anything that changed while it was away.
		.onChange(of: scenePhase) { _, phase in
			if phase == .active, let store { Task { await store.load() } }
		}
	}

	private func prepare() async {
		guard store == nil, let runtime else { return }
		let made = SettingsServices(environment: runtime.environment).integrationsStore()
		ownStore = made
		await made.load()
	}

	/// OAuth providers connect in the sheet, key providers on a form, the rest explain themselves.
	private func connect(_ providerID: String, _ store: IntegrationsStore) {
		if store.supportsNativeConnect(providerID) {
			Task { await store.connect(providerID: providerID) }
		} else if store.connectsWithKey(providerID), let runtime {
			keyForm = SettingsServices(environment: runtime.environment)
				.connectWithKeyStore(providerID: providerID, providerName: store.connectName(providerID))
		} else {
			store.explainComputerOnly(providerID)
		}
	}
}
