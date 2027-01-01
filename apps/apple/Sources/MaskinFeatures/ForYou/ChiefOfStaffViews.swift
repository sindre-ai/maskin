import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The Chief of Staff's avatar: the app's own agent avatar, so its initials and tint match
/// everywhere else the agent appears.
struct ChiefOfStaffTile: View {
	var size: CGFloat = MaskinSpace.s12

	var body: some View {
		ActorAvatar(name: "Chief of Staff", kind: .agent, size: size)
	}
}

/// Three questions specific to the card, shown above its composer while it is focused. Tapping
/// one sends it as the reader's message.
struct QuickQuestionChips: View {
	let questions: [String]
	let ask: (String) -> Void

	var body: some View {
		ScrollView(.horizontal, showsIndicators: false) {
			HStack(spacing: MaskinSpace.s3) {
				ForEach(questions, id: \.self) { question in
					Button { ask(question) } label: {
						Text(question)
							.font(MaskinTypeface.sans(MaskinFontSize.t13_5, weight: .semibold))
							.foregroundStyle(MaskinColor.ink)
							.padding(.horizontal, MaskinSpace.s7)
							.frame(minHeight: MaskinSpace.s14 + MaskinSpace.s1)
							.background(MaskinSurface.fill, in: Capsule())
					}
					.buttonStyle(.maskinPressed(.shrink))
				}
			}
		}
		.scrollClipDisabled()
	}
}

/// The Chief of Staff pop-up: a bottom sheet over For You holding the real conversation about the
/// card's object. The thread, composer, bubbles and agent replies are the Chats ones.
struct ChiefOfStaffSheet: View {
	let environment: AppEnvironment
	let desk: ChiefOfStaffDesk
	let presented: ChiefOfStaffDesk.Presented
	/// Closes the thread where it is not a sheet (the iPad detail column). Nil: dismiss the sheet.
	var onClose: (() -> Void)?
	/// iPad form sheet: a compact copy of the card with its options, above the thread. Deciding
	/// here updates the feed card, since both read the same store entry.
	var card: AnyView?

	@Environment(\.dismiss) private var dismiss
	@State private var holder = Holder()
	@State private var showParticipants = false

	@MainActor
	private final class Holder {
		var built: (chat: ChatStore, composer: ChatComposerModel)?
		var sent = false
	}

	private func make() -> (chat: ChatStore, composer: ChatComposerModel) {
		let session = environment.auth.session
		let chat = Self.makeChat(environment: environment, desk: desk, conversationID: presented.conversationID)
		let source = APIChatsSource(client: environment.client, workspaceID: environment.workspaceId ?? "", largeUploads: environment.largeUploads)
		return (chat, ChatComposerModel(uploader: source, selfActorID: session?.actorId ?? ""))
	}

	/// The chat store every For You surface uses for one conversation (this sheet and the briefing
	/// viewer's follow-up panel): same queue, same cache, same live events as the Chats tab.
	static func makeChat(environment: AppEnvironment, desk: ChiefOfStaffDesk, conversationID: String) -> ChatStore {
		let session = environment.auth.session
		let source = APIChatsSource(client: environment.client, workspaceID: environment.workspaceId ?? "")
		let chat = ChatStore(
			conversationID: conversationID, currentActorID: session?.actorId ?? "",
			currentActorName: session?.name ?? L10n.tr("You"), api: source,
			queue: ChatsRuntime.shared(environment: environment).queue, events: environment.events,
			cache: environment.snapshotCache)
		chat.trace = ActivityStore(
			source: HTTPSessionActivitySource(environment: environment), cache: environment.snapshotCache)
		chat.onMarkedRead = { [conversations = desk.conversations] id, _ in
			Task { await conversations.markRead(id, serverAlreadyKnows: true) }
		}
		return chat
	}

	var body: some View {
		let built = holder.built ?? make()
		let _ = { holder.built = built }()
		NavigationStack {
			VStack(spacing: 0) {
				header
				if let card {
					ScrollView { card.padding(.horizontal, MaskinSpace.s9).padding(.bottom, MaskinSpace.s5) }
						.frame(maxHeight: 280)
						.fixedSize(horizontal: false, vertical: true)
				}
				if card != nil {
					QuickQuestionChips(questions: ForYouQuickQuestions.chips(for: presented.card)) { question in
						_ = built.chat.send(question, metadata: nil)
					}
					.padding(.horizontal, MaskinSpace.s9)
					.padding(.bottom, MaskinSpace.s4)
				}
				Divider()
				ChatThreadView(
					store: built.chat, composer: built.composer, conversations: desk.conversations,
					onShowParticipants: { showParticipants = true })
			}
			#if os(iOS)
			.toolbar(.hidden, for: .navigationBar)
			#endif
		}
		.ambientBackground(showsBottom: false)
		.task { sendPending(built) }
		.sheet(isPresented: $showParticipants) {
			PeopleSheet(chat: built.chat, conversations: desk.conversations)
				.presentationDetents([.medium, .large])
		}
	}

	/// The message that opened the sheet goes out once, through the same queue as any chat send.
	private func sendPending(_ built: (chat: ChatStore, composer: ChatComposerModel)) {
		guard !holder.sent, let pending = desk.takePending() else { return }
		holder.sent = true
		if built.chat.send(pending.text, metadata: pending.metadata) == nil {
			built.composer.text = pending.text
		}
	}

	private var header: some View {
		HStack(spacing: MaskinSpace.s7) {
			ActorAvatar(name: presented.recipient.name, kind: .agent, size: MaskinSpace.s14 + MaskinSpace.s3)
				.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text(presented.recipient.name).maskinText(.sheetTitle).foregroundStyle(MaskinColor.ink)
				Text(ChiefOfStaffThreads.title(for: presented.card))
					.maskinText(.caption).foregroundStyle(MaskinColor.ink4).lineLimit(1)
			}
			Spacer(minLength: MaskinSpace.s3)
			Button { if let onClose { onClose() } else { dismiss() } } label: {
				Image(systemName: "xmark")
					.maskinSymbol(MaskinFontSize.t13, weight: .bold)
					.foregroundStyle(MaskinColor.ink4)
					.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
			}
			.accessibilityLabel("Close")
		}
		.padding(.horizontal, MaskinSpace.s9)
		.padding(.vertical, MaskinSpace.s4)
		.accessibilityElement(children: .contain)
	}
}
