import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The chat's Overview, from the ... menu: Items (what messages link to, then what the chat's
/// runs made that no message links to), Background (every
/// session the chat handed work to, grouped by where it stands) and Computers (each agent's
/// computer, with what it waits for you to do). The web's right-hand Overview drawer, as a sheet.
struct OverviewSheet: View {
	let store: ChatStore
	let entries: [LinkedEntry]
	let onJump: (LinkedEntry) -> Void
	let onApproved: (LinkedEntry, _ title: String?, _ body: String) -> Void
	/// Posts into this chat, as the cards do (Done on a computer request).
	let onReply: (String, ChatSendMetadata) -> Void
	@State var tab: OverviewTab = .items

	@Environment(\.linkedItems) private var linked
	@Environment(\.dismiss) private var dismiss
	@Environment(AppRuntime.self) private var runtime: AppRuntime?

	private var background: [ChatBackground.Section] {
		ChatBackground.sections(messages: store.allMessages, answeredQuestionIDs: store.answeredQuestionIDs)
	}

	private var agents: [ChatParticipant] { store.participants.filter { $0.kind == .agent } }

	/// What the chat's runs made that no message links to: a linked one shows once, as its card.
	private var produced: [ChatProducedItem] {
		ChatProduced.unlinked(store.producedItems, linkedKeys: Set(entries.map(\.id)))
	}

	private func count(_ tab: OverviewTab) -> Int {
		switch tab {
		case .items: entries.count + produced.count
		case .background: ChatBackground.count(background)
		case .computers: agents.count
		}
	}

	var body: some View {
		NavigationStack {
			VStack(spacing: 0) {
				Picker("Overview", selection: $tab) {
					ForEach(OverviewTab.allCases) { tab in
						Text(verbatim: "\(L10n.tr(tab.title)) \(count(tab))").tag(tab)
					}
				}
				.pickerStyle(.segmented)
				.padding(.horizontal, MaskinSpace.s9)
				.padding(.vertical, MaskinSpace.s5)
				switch tab {
				case .items:
					LinkedItemsContent(
						entries: entries, produced: produced, isLoadingProduced: store.isLoadingProduced,
						onJump: onJump, onApproved: onApproved)
				case .background:
					BackgroundTab(sections: background)
				case .computers:
					ComputersTab(
						agents: agents, pending: ChatComputers.pendingRequests(messages: store.allMessages),
						conversationID: store.conversationID, onReply: onReply)
				}
			}
			.background(MaskinSurface.grouped)
			.navigationTitle("Overview")
			#if os(iOS)
			.navigationBarTitleDisplayMode(.inline)
			#endif
			.toolbar {
				ToolbarItem(placement: .confirmationAction) {
					Button("Done") { dismiss() }
				}
			}
		}
		.presentationDetents([.medium, .large])
		.presentationDragIndicator(.visible)
		// The shell presents an object or a file from above everything, and cannot while this sheet
		// is up: close it first.
		.environment(\.linkedOpen, { target in openAfterClosing(target) })
		.task { await store.refreshProduced() }
	}

	private func openAfterClosing(_ target: LinkedTarget) {
		LinkedOpener.openAfterClosing(
			target, close: { dismiss() }, runtime: runtime, elsewhere: linked?.otherWorkspaceURL(for: target))
	}
}

/// Background: one card per group, a row for each session handed work.
private struct BackgroundTab: View {
	let sections: [ChatBackground.Section]

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: MaskinSpace.s9) {
				Text(ChatBackground.summary(sections)).maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
				if sections.isEmpty {
					EmptyState(
						symbol: "tray", title: "No background sessions yet",
						message: "When an agent in this chat hands work to another agent, it shows up here.")
				}
				ForEach(sections) { section in
					VStack(alignment: .leading, spacing: MaskinSpace.s3) {
						Text(section.group.title.uppercased()).maskinText(.microLabel).foregroundStyle(MaskinColor.ink4)
							.accessibilityAddTraits(.isHeader)
						let shape = RoundedRectangle(cornerRadius: MaskinRadius.card, style: .continuous)
						VStack(alignment: .leading, spacing: 0) {
							ForEach(Array(section.sessions.enumerated()), id: \.element.id) { index, session in
								if index > 0 { Rectangle().fill(MaskinSurface.line).frame(height: 1) }
								HandoffRow(session: session)
							}
						}
						.frame(maxWidth: .infinity, alignment: .leading)
						.background(MaskinSurface.cardInset, in: shape)
						.overlay(shape.strokeBorder(MaskinSurface.line, lineWidth: 1))
					}
				}
			}
			.padding(.horizontal, MaskinSpace.s9)
			.padding(.vertical, MaskinSpace.s6)
		}
	}
}

/// Computers: every agent in the chat, always reachable. An agent that asked for help shows its
/// request card (Open computer and Done); the others show Open computer.
private struct ComputersTab: View {
	let agents: [ChatParticipant]
	let pending: [String: ChatMessage]
	let conversationID: String
	let onReply: (String, ChatSendMetadata) -> Void

	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	#if os(iOS)
	@State private var opened: ChatParticipant?
	#endif

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: MaskinSpace.s9) {
				if agents.isEmpty {
					EmptyState(
						symbol: "desktopcomputer", title: "No computers yet",
						message: "When an agent joins this chat, its computer shows up here.")
				}
				ForEach(agents) { agent in
					VStack(alignment: .leading, spacing: MaskinSpace.s4) {
						if let message = pending[agent.id], let request = ComputerRequest(message: message) {
							ComputerRequestCard(
								request: request, agentID: agent.id, agentName: agent.name, conversationID: conversationID,
								messageID: message.serverID, answered: nil, onReply: onReply)
						} else {
							Text("\(agent.name)'s computer").maskinText(.headline).foregroundStyle(MaskinColor.ink)
							#if os(iOS)
							if runtime != nil {
								RequestCardButton(title: "Open computer", primary: true) { opened = agent }
							}
							#endif
						}
					}
				}
			}
			.padding(.horizontal, MaskinSpace.s9)
			.padding(.vertical, MaskinSpace.s6)
		}
		#if os(iOS)
		.fullScreenCover(item: $opened) { agent in
			if let runtime {
				ComputerScreen(
					agentName: agent.name, agentID: agent.id, environment: runtime.environment, onDone: { opened = nil })
			}
		}
		#endif
	}
}
