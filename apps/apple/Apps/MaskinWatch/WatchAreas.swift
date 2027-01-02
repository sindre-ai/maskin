import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Chats, the area the app opens on: the mic first (Ask Chief of Staff, routed as on Home), a row
/// under it that opens For You when decisions wait, and then the recent chats with any digital
/// employee. The agent picker is its own task and lands under the mic.
struct WatchChatsArea: View {
	/// How many decisions wait on the wearer.
	let count: Int
	/// The earlier chats; nil while nobody is signed in.
	let chats: WatchChatsStore?
	/// A chat row was tapped: its last answer opens.
	let open: @MainActor (WatchChatRow) -> Void
	/// Plus was tapped: the agent picker opens.
	let newChat: @MainActor () -> Void
	/// The mic was tapped: the watch starts listening by itself.
	let listen: @MainActor () -> Void
	let showForYou: @MainActor () -> Void

	var body: some View {
		ScrollView {
			VStack(spacing: MaskinSpace.s3) {
				HStack(spacing: MaskinSpace.gapDefault) {
					Text("Chats").font(WatchType.title()).foregroundStyle(MaskinColor.ink)
					Spacer(minLength: 0)
					Button(action: newChat) {
						Image(systemName: "plus")
							.font(.system(size: MaskinFontSize.t16, weight: .bold))
							.foregroundStyle(MaskinColor.ink)
							.frame(width: WatchMetrics.target, height: WatchMetrics.target)
							.background(MaskinSurface.fillStrong, in: Circle())
							.contentShape(Circle())
					}
					.buttonStyle(.plain)
					.accessibilityLabel("New chat")
				}
				// Clear of the page indicator the Digital Crown draws on the right edge.
				.padding(.trailing, MaskinSpace.s5)
				Button(action: listen) {
					HStack(spacing: MaskinSpace.gapLoose) {
						Image(systemName: "mic.fill")
							.font(.system(size: MaskinFontSize.t16, weight: .bold))
							.foregroundStyle(MaskinSurface.onInverse)
							.frame(width: WatchMetrics.tile + MaskinSpace.s4, height: WatchMetrics.tile + MaskinSpace.s4)
							.background(MaskinSurface.inverse, in: Circle())
						Text("Ask Chief of Staff").font(WatchType.row()).foregroundStyle(MaskinColor.ink)
							.multilineTextAlignment(.leading).lineLimit(2)
						Spacer(minLength: 0)
					}
					.padding(.horizontal, MaskinSpace.s4)
					.frame(maxWidth: .infinity, minHeight: WatchMetrics.target + MaskinSpace.s4)
					.background(MaskinSurface.fillStrong, in: Capsule())
					.contentShape(Capsule())
				}
				.buttonStyle(.plain)
				.accessibilityLabel("Ask Chief of Staff")
				if count > 0 {
					Button(action: showForYou) {
						HStack(spacing: MaskinSpace.gapLoose) {
							WatchCountBadge(count: count)
							Text(count == 1 ? "needs you" : "need you").font(WatchType.row()).foregroundStyle(MaskinColor.ink)
							Spacer(minLength: 0)
						}
						.padding(.horizontal, MaskinSpace.s4)
						.frame(maxWidth: .infinity, minHeight: WatchMetrics.target)
						.background(MaskinSurface.fillStrong, in: Capsule())
						.contentShape(Capsule())
					}
					.buttonStyle(.plain)
				}
				WatchEarlierChats(chats: chats, ask: listen, open: open)
			}
			.padding(.horizontal, MaskinSpace.s1)
		}
		.task { await chats?.load() }
	}
}

/// The earlier chats under the mic: loading, empty, error, offline (the last list, with when it was
/// read) and the rows themselves.
struct WatchEarlierChats: View {
	let chats: WatchChatsStore?
	let ask: @MainActor () -> Void
	let open: @MainActor (WatchChatRow) -> Void

	var body: some View {
		if let chats {
			let rows = chats.rows()
			switch chats.phase {
			case .idle, .loading:
				if rows.isEmpty { WatchSpinner().frame(maxWidth: .infinity).padding(.top, MaskinSpace.s4) } else { list(rows, chats) }
			case .failed(let message) where rows.isEmpty:
				VStack(spacing: MaskinSpace.gapDefault) {
					Text("Couldn't load chats").font(WatchType.question()).foregroundStyle(MaskinColor.ink)
					Text(message).font(WatchType.caption()).foregroundStyle(MaskinColor.ink3)
						.multilineTextAlignment(.center)
					Button { Task { await chats.load() } } label: { WatchCapsule(title: "Try again", prominent: true) }
						.buttonStyle(.plain)
				}
			default:
				list(rows, chats)
			}
		}
	}

	@ViewBuilder
	private func list(_ rows: [WatchChatRow], _ chats: WatchChatsStore) -> some View {
		if rows.isEmpty {
			VStack(spacing: MaskinSpace.gapDefault) {
				Text("No chats yet").font(WatchType.question()).foregroundStyle(MaskinColor.ink)
				Button(action: ask) { WatchCapsule(title: "Ask a question") }.buttonStyle(.plain)
			}
		} else {
			if let offline = chats.offlineLabel() {
				Text(offline).font(WatchType.caption()).foregroundStyle(MaskinColor.ink4)
					.frame(maxWidth: .infinity, alignment: .leading)
			}
			ForEach(rows) { row in
				Button { open(row) } label: { WatchChatRowView(row: row) }.buttonStyle(.plain)
			}
		}
	}
}

/// One earlier chat: the agent's tile, its name, how long ago, one plain line and an unread dot.
struct WatchChatRowView: View {
	let row: WatchChatRow

	var body: some View {
		HStack(spacing: MaskinSpace.gapLoose) {
			WatchTile(name: row.name)
			VStack(alignment: .leading, spacing: 0) {
				HStack(spacing: MaskinSpace.gapDefault) {
					Text(row.name).font(WatchType.row()).foregroundStyle(MaskinColor.ink).lineLimit(1)
					Spacer(minLength: 0)
					Text(row.time).font(WatchType.caption()).foregroundStyle(MaskinColor.ink4).lineLimit(1)
				}
				if !row.line.isEmpty {
					Text(row.line).font(WatchType.caption()).foregroundStyle(MaskinColor.ink3).lineLimit(1)
				}
			}
			if row.unread {
				Circle().fill(MaskinColor.sigHi).frame(width: WatchMetrics.dot, height: WatchMetrics.dot)
					.accessibilityHidden(true)
			}
		}
		.padding(.horizontal, MaskinSpace.s4)
		.frame(maxWidth: .infinity, minHeight: WatchMetrics.target + MaskinSpace.s4)
		.background(MaskinSurface.fillStrong, in: Capsule())
		.contentShape(Capsule())
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("\(row.name), \(row.time)\(row.unread ? ", unread" : ""). \(row.line)")
	}
}

/// Briefing: the daily card and, behind it, the player. Both as they were on the Flows pager.
struct WatchBriefingArea: View {
	let needsCount: Int
	let store: ForYouStore?
	let watch: MaskinWatchStore
	/// A complication or link asked for the player; cleared once it is showing.
	@Binding var playing: Bool

	var body: some View {
		NavigationStack {
			VStack(spacing: MaskinSpace.s3) {
				Text("Briefing").font(WatchType.title()).foregroundStyle(MaskinColor.ink)
					.frame(maxWidth: .infinity, alignment: .leading)
					.padding(.trailing, MaskinSpace.s5)
				WatchFlowCard(tile: WatchFlowsLayout.dailyTile(needsCount: needsCount)) { playing = true }
			}
			.padding(.horizontal, MaskinSpace.s1)
			.toolbar(.hidden, for: .navigationBar)
			.containerBackground(for: .navigation) { WatchBackdrop() }
			.navigationDestination(isPresented: $playing) {
				WatchPlayer(store: store, watch: watch)
			}
		}
	}
}
