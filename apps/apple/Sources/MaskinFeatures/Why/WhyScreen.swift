import MaskinCore
import MaskinDesign
import SwiftUI

extension AppEnvironment {
	/// The read-only gate-record routes behind the Why page.
	@MainActor
	func gateRecordRemote() -> URLSessionGateRecords {
		URLSessionGateRecords(
			baseURL: baseURL, clientSource: clientSource, credentials: auth.credentialsProvider)
	}
}

/// The Why page of one item: what started it, which rule applied, the checks, who decided and the
/// result, with Replay on each decision. The web page shows the same words.
struct WhyScreen: View {
	let environment: AppEnvironment
	let entityId: String
	@State private var store: WhyStore?

	var body: some View {
		Group {
			if let store {
				WhyContent(store: store)
			} else {
				ProgressView()
			}
		}
		.navigationTitle("Why did this go out")
		#if os(iOS)
			.navigationBarTitleDisplayMode(.inline)
		#endif
		.task {
			guard store == nil else { return }
			let made = WhyStore(entityId: entityId, remote: environment.gateRecordRemote())
			store = made
			await made.load()
		}
	}
}

private struct WhyContent: View {
	let store: WhyStore

	var body: some View {
		switch store.phase {
		case .idle, .loading:
			ProgressView()
				.frame(maxWidth: .infinity, maxHeight: .infinity)
		case .failed(let message):
			ContentUnavailableView {
				Label("Couldn't load the record", systemImage: "exclamationmark.triangle")
			} description: {
				Text(message)
			} actions: {
				Button("Try again") { Task { await store.load() } }
			}
		case .loaded:
			if store.isNotRecorded {
				ContentUnavailableView(
					WhyWording.notRecorded, systemImage: "questionmark.folder",
					description: Text(
						"The gate has no record for this item. It may have gone out before records were kept."))
			} else {
				List {
					ForEach(store.chain?.decisions ?? []) { decision in
						WhyDecisionSection(store: store, decision: decision)
					}
				}
			}
		}
	}
}

private struct WhyDecisionSection: View {
	let store: WhyStore
	let decision: GateDecision

	var body: some View {
		Section {
			if !decision.wording.text.isEmpty {
				VStack(alignment: .leading, spacing: MaskinSpace.s1) {
					Text(decision.wording.cause)
					Text(decision.wording.changedBy)
						.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
				}
			}
			ForEach(WhyWording.chainRows(decision)) { row in
				LabeledContent(row.label) {
					Text(row.value)
						.foregroundStyle(row.value == WhyWording.notRecorded ? MaskinColor.ink4 : MaskinColor.ink)
						.multilineTextAlignment(.trailing)
				}
			}
			ForEach(decision.rowChanges, id: \.eventId) { change in
				Text(
					change.kind == "dropped"
						? L10n.tr("Rule moved down: {{detail}}", ["detail": change.detail])
						: L10n.tr("Rule put back: {{detail}}", ["detail": change.detail]))
			}
			replayButton
			if let state = store.replays[decision.eventId] {
				WhyReplayBlock(state: state)
			}
		} header: {
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text(WhyWording.outcome(decision.outcome)).maskinText(.headline)
				Text(headerDetail).maskinText(.caption)
			}
			.textCase(nil)
		}
	}

	private var headerDetail: String {
		var parts = [WhyWording.time(decision.at)]
		if decision.rehearsed { parts.append(L10n.tr("Rehearsed, nothing sent")) }
		if decision.nobodyWatching { parts.append(L10n.tr("Nobody watching")) }
		return parts.joined(separator: " · ")
	}

	private var replayButton: some View {
		let open = store.replays[decision.eventId] != nil
		return Button(open ? L10n.tr("Hide replay") : L10n.tr("Replay")) {
			if open {
				store.hideReplay(eventId: decision.eventId)
			} else {
				Task { await store.replay(eventId: decision.eventId) }
			}
		}
		.frame(minHeight: MaskinSpace.touchMin)
	}
}

/// Then and now, side by side, one row per control. A differing row is marked in words.
private struct WhyReplayBlock: View {
	let state: WhyStore.ReplayState

	var body: some View {
		switch state {
		case .loading:
			ProgressView()
		case .failed(let message):
			Text(message).foregroundStyle(MaskinColor.ink4)
		case .loaded(.inputsNotRecorded(let message)):
			Text(message)
		case .loaded(.ok(_, _, _, let summary, let rows)):
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text(summary).maskinText(.headline)
				Text("Reads only. Nothing was sent, released or changed.")
					.maskinText(.caption).foregroundStyle(MaskinColor.ink4)
			}
			ForEach(rows) { row in
				VStack(alignment: .leading, spacing: MaskinSpace.s1) {
					Text(WhyWording.control(row.control)).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					HStack(alignment: .top, spacing: MaskinSpace.s5) {
						VStack(alignment: .leading, spacing: MaskinSpace.s1) {
							Text(L10n.tr("why.replay.then")).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
							Text(WhyWording.replayValue(row.control, row.before))
						}
						.frame(maxWidth: .infinity, alignment: .leading)
						VStack(alignment: .leading, spacing: MaskinSpace.s1) {
							Text(row.differs ? L10n.tr("Now, differs") : L10n.tr("Now")).maskinText(.caption)
								.foregroundStyle(MaskinColor.ink4)
							Text(WhyWording.replayValue(row.control, row.now))
						}
						.frame(maxWidth: .infinity, alignment: .leading)
					}
					if let note = row.note {
						Text(note).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
					}
				}
				.accessibilityElement(children: .combine)
			}
		}
	}
}
