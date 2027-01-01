import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Chats, the area the app opens on: the mic first (Ask Chief of Staff, routed as on Home), and a
/// row under it that opens For You when decisions wait. Earlier chats and the agent picker are
/// their own tasks and land under these rows.
struct WatchChatsArea: View {
	/// How many decisions wait on the wearer.
	let count: Int
	/// The mic was tapped: the watch starts listening by itself.
	let listen: @MainActor () -> Void
	let showForYou: @MainActor () -> Void

	var body: some View {
		ScrollView {
			VStack(spacing: MaskinSpace.s3) {
				Text("Chats").font(WatchType.title()).foregroundStyle(MaskinColor.ink)
					.frame(maxWidth: .infinity, alignment: .leading)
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
			}
			.padding(.horizontal, MaskinSpace.s1)
		}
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
