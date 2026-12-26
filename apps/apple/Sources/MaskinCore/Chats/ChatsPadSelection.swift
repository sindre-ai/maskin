import Foundation

/// Which chat the iPad's detail pane opens when nothing is selected: an empty pane is a dead end
/// while there is a chat to read. The empty state is only for a workspace with no chats at all.
public enum ChatsPadSelection {
	/// The chat the person had open last if it is still in the list, else the newest chat with
	/// something unread, else the newest chat. Later and archived chats are not picked for the person.
	public static func chatToOpen(lastOpenID: String?, in chats: [ConversationSummary]) -> String? {
		let candidates = chats.filter { !$0.later && !$0.archived }
		if let lastOpenID, chats.contains(where: { $0.id == lastOpenID && !$0.archived }) { return lastOpenID }
		func newest(_ list: [ConversationSummary]) -> ConversationSummary? {
			list.max { ($0.activityDate ?? .distantPast) < ($1.activityDate ?? .distantPast) }
		}
		return (newest(candidates.filter(\.isUnread)) ?? newest(candidates))?.id
	}
}
