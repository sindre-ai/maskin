import Foundation

/// Which half of a support chat a conversation is. The server keeps one chat in the customer's
/// workspace and one in ours and copies messages between them; both show under the External pill.
public enum ExternalChatSide: String, Sendable, Codable, Hashable {
	/// The copy in the customer's workspace.
	case customer
	/// Our copy of a customer's chat.
	case team

	/// Reads the server's value. Anything else (null, a value from a newer server) is no support chat.
	public init?(serverValue: String?) {
		guard let serverValue, let side = ExternalChatSide(rawValue: serverValue) else { return nil }
		self = side
	}
}

/// The words of the External pill and the notice line. Same words as the web.
public enum ExternalChatCopy {
	public static var pill: String { L10n.tr("External") }
	/// The fixed line at the top of the customer's copy.
	public static var notice: String {
		L10n.tr("People from Maskin in this chat can read it, and nothing else in your workspace.")
	}
	public static var empty: String { L10n.tr("No chats with people outside this workspace yet.") }
}

extension ConversationSummary {
	/// The customer's copy of a support chat: the one that carries the notice line.
	public var showsExternalNotice: Bool { external == .customer }
}

/// The rules of the External pill, as plain values so they test without a view.
public enum ExternalChatRules {
	/// The support chats to list: only chats the server marked external, and not the archived ones.
	/// A server that does not know the filter answers with every chat; only a marked one is kept.
	public static func rows(from conversations: [ConversationSummary]) -> [ConversationSummary] {
		conversations.filter { $0.external != nil && !$0.archived }
	}

	/// An unread support chat puts a dot on the pill, never a count.
	public static func hasUnread(_ rows: [ConversationSummary]) -> Bool {
		rows.contains { $0.isUnread }
	}

	/// The pill is there only when the person has a support chat, or while it is selected.
	public static func showsPill(rows: [ConversationSummary], selected: Bool) -> Bool {
		!rows.isEmpty || selected
	}
}
