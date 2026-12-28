import Foundation

extension Collection where Element == ConversationSummary {
	/// How many chats have something unread (not how many messages): the Chats tab badge. It uses the
	/// Unread chip's own rule (a chat on Later is out of it), so the badge and the chip count the same.
	public var unreadChatCount: Int { filter(ChatListFilter.unread.includes).count }
}
