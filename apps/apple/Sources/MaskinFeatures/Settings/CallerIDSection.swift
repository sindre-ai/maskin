#if os(iOS)
	import MaskinCore
	import MaskinDesign
	import MaskinUI
	import SwiftUI

	/// Settings > Advanced > Native surfaces > Caller ID: whether the phone shows the names of the
	/// people Maskin holds when they ring, read from the phone's own answer. When it is off, the
	/// three steps that switch it on. iPhone only: a call screen has no web counterpart.
	struct CallerIDSection: View {
		let runtime: AppRuntime
		@State private var refreshing = false

		static var steps: [String] {
			[
				L10n.tr("Open the Settings app and tap Phone."),
				L10n.tr("Tap Call Blocking and Identification."),
				L10n.tr("Switch on Maskin."),
			]
		}

		private var store: CallerIDStatusStore { runtime.callerIDStatus }

		var body: some View {
			Section {
				HStack {
					VStack(alignment: .leading, spacing: MaskinSpace.s1) {
						Label("Caller ID", systemImage: "phone.arrow.down.left").foregroundStyle(MaskinColor.ink)
						Text(Self.summary(for: store.status, count: store.loadedCount))
							.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					}
					Spacer()
					Text(Self.statusTitle(store.status)).foregroundStyle(MaskinColor.ink4)
				}
				.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
				.accessibilityElement(children: .combine)
				.task { await store.refreshStatus() }
				if store.status != .enabled {
					ForEach(Array(Self.steps.enumerated()), id: \.offset) { index, step in
						NumberedStep(number: index + 1, text: step)
					}
				}
				Button {
					Task {
						refreshing = true
						await runtime.refreshCallerID(force: true)
						refreshing = false
					}
				} label: {
					HStack {
						Text("Refresh names")
						if refreshing { Spacer(); ProgressView() }
					}
				}
				.disabled(refreshing)
			} header: {
				Text("Caller ID")
			} footer: {
				Text(
					"Names and numbers come from your Maskin contacts and stay on this phone. Signing out removes them. Your own Contacts win over this list."
				)
			}
		}

		static func statusTitle(_ status: CallerIDStatus) -> String {
			switch status {
			case .enabled: L10n.tr("On")
			case .disabled: L10n.tr("Off")
			case .unknown: L10n.tr("Not known")
			}
		}

		static func summary(for status: CallerIDStatus, count: Int) -> String {
			switch status {
			case .enabled:
				if count == 0 { return L10n.tr("On, but no names are loaded yet") }
				if count == 1 { return L10n.tr("{{count}} number loaded", ["count": "1"]) }
				return L10n.tr("{{count}} numbers loaded", ["count": String(count)])
			case .disabled: return L10n.tr("Show a contact's name when they call")
			case .unknown: return L10n.tr("The phone has not said whether it is on")
			}
		}
	}
#endif
