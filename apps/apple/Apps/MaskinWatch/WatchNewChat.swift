import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// New chat, step one: the agents a person can start a chat with, names only. Loading, empty and
/// error are states of the list, and Cancel goes back to Chats.
struct WatchAgentPicker: View {
	let chats: WatchChatsStore?
	let pick: @MainActor (WatchAgentChoice) -> Void
	@Environment(\.dismiss) private var dismiss

	var body: some View {
		ScrollView {
			VStack(spacing: MaskinSpace.s3) {
				Text("New chat").font(WatchType.title()).foregroundStyle(MaskinColor.ink)
					.frame(maxWidth: .infinity, alignment: .leading)
				content
				WatchQuietButton(title: "Cancel") { dismiss() }
			}
			.padding(.horizontal, MaskinSpace.s1)
		}
		.containerBackground(for: .navigation) { WatchBackdrop() }
		.task { await chats?.loadAgents() }
	}

	@ViewBuilder
	private var content: some View {
		if let chats {
			switch chats.agentsPhase {
			case .idle, .loading:
				WatchSpinner().frame(maxWidth: .infinity).padding(.top, MaskinSpace.s4)
			case .failed:
				VStack(spacing: MaskinSpace.gapDefault) {
					Text("Couldn't load agents").font(WatchType.question()).foregroundStyle(MaskinColor.ink)
					Button { Task { await chats.loadAgents() } } label: { WatchCapsule(title: "Try again", prominent: true) }
						.buttonStyle(.plain)
				}
			case .loaded:
				if chats.agents.isEmpty {
					Text("No agents to chat with yet.").font(WatchType.caption()).foregroundStyle(MaskinColor.ink3)
						.multilineTextAlignment(.center)
				} else {
					ForEach(chats.agents) { agent in
						Button { pick(agent) } label: { WatchAgentRowView(name: agent.name) }.buttonStyle(.plain)
					}
				}
			}
		} else {
			Text("Sign in to start a chat.").font(WatchType.caption()).foregroundStyle(MaskinColor.ink3)
		}
	}
}

/// One agent in the picker: its tile and its name.
struct WatchAgentRowView: View {
	let name: String

	var body: some View {
		HStack(spacing: MaskinSpace.gapLoose) {
			WatchTile(name: name)
			Text(name).font(WatchType.row()).foregroundStyle(MaskinColor.ink).lineLimit(2)
				.multilineTextAlignment(.leading)
			Spacer(minLength: 0)
		}
		.padding(.horizontal, MaskinSpace.s4)
		.frame(maxWidth: .infinity, minHeight: WatchMetrics.target)
		.background(MaskinSurface.fillStrong, in: Capsule())
		.contentShape(Capsule())
		.accessibilityElement(children: .ignore)
		.accessibilityLabel(name)
	}
}

/// New chat, step two: Tap to ask. The system's dictation listens and hands back the words, which
/// go to this agent in a chat of their own.
struct WatchNewChatScreen: View {
	let agent: WatchAgentChoice
	let ask: @MainActor (String) -> Void
	@Environment(\.dismiss) private var dismiss

	var body: some View {
		VStack(spacing: MaskinSpace.gapLoose) {
			HStack(spacing: MaskinSpace.gapDefault) {
				WatchTile(name: agent.name)
				Text(agent.name).font(WatchType.name()).foregroundStyle(MaskinColor.ink).lineLimit(1)
			}
			WatchDictate(accessibility: "Ask \(agent.name)", send: ask) {
				WatchMicGlyph(size: WatchMetrics.mic)
			}
			Text("Tap to ask.").font(WatchType.action()).foregroundStyle(MaskinColor.ink)
			WatchQuietButton(title: "Cancel") { dismiss() }
		}
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.padding(.horizontal, MaskinSpace.s1)
		.containerBackground(for: .navigation) { WatchBackdrop() }
	}
}
