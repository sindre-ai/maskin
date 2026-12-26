import Foundation

/// The words the redesigned thread pill, the Threads for this chat list and the header button use
///. Same wording as the web app, so one thread reads the same on both.
public enum ThreadStateText {
	/// "2 new replies · 14:52" when some are unread (the number is the replies not yet seen),
	/// "3 replies · last 14:52" when none are. Without a time the time part is left out.
	public static func pill(_ summary: ThreadSummary, clock: String?) -> String {
		let unread = summary.unreadCount > 0
		let head = ThreadSummary.label(count: summary.replyCount, unread: summary.unreadCount)
		guard let clock else { return head }
		return unread
			? L10n.tr("{{head}} · {{clock}}", ["head": head, "clock": clock])
			: L10n.tr("{{head}} · last {{clock}}", ["head": head, "clock": clock])
	}

	/// The second line of a Threads row. Unread: "2 new replies · 14:52". Read: "3 replies · last
	/// from Code Reviewer", or just "3 replies" when the newest reply is not held.
	public static func row(_ item: ThreadListItem, clock: String?) -> String {
		if item.isUnread { return pill(item.summary, clock: clock) }
		let head = ThreadSummary.label(count: item.summary.replyCount, unread: 0)
		guard let last = item.lastReply else { return head }
		return L10n.tr("{{head}} · last from {{name}}", ["head": head, "name": last.actorName])
	}

	/// The header button's VoiceOver label: "Threads, 2 with new replies", or "Threads".
	public static func headerLabel(unreadThreads: Int) -> String {
		unreadThreads > 0
			? L10n.tr("Threads, {{count}} with new replies", ["count": String(unreadThreads)]) : L10n.tr("Threads")
	}

	/// The threads that live in one chat: unread first, then the rest, each group newest first. No
	/// sections: the list is flat.
	public static func inChat(_ items: [ThreadListItem], conversationID: String) -> [ThreadListItem] {
		let sections = ThreadListSections(items.filter { $0.conversationID == conversationID })
		return sections.new + sections.earlier
	}

	/// How many threads in one chat have replies the person has not seen (a count of threads, not
	/// of replies).
	public static func unreadThreadCount(_ items: [ThreadListItem], conversationID: String) -> Int {
		items.filter { $0.conversationID == conversationID && $0.isUnread }.count
	}

	/// "14:52": the wall clock of a reply, 24-hour, in the given time zone (the phone's by default).
	public static func clock(_ date: Date?, timeZone: TimeZone = .current) -> String? {
		guard let date else { return nil }
		let formatter = DateFormatter()
		formatter.locale = Locale(identifier: "en_US_POSIX")
		formatter.timeZone = timeZone
		formatter.dateFormat = "HH:mm"
		return formatter.string(from: date)
	}
}
