import Foundation

/// A draft as the batch card showed it: the object, its title, and the preview whose fingerprint a tap
/// approves.
public struct LinkedBatchDraft: Equatable, Sendable, Identifiable {
	public var objectID: String
	public var title: String?
	public var preview: ObjectPreview

	public var id: String { objectID }

	public init(objectID: String, title: String?, preview: ObjectPreview) {
		self.objectID = objectID
		self.title = title
		self.preview = preview
	}

	/// "Untitled" for a draft with no title, so the agent is always told a name.
	public var displayTitle: String {
		let trimmed = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
		return trimmed.isEmpty ? "Untitled" : trimmed
	}
}

/// What one tap did, draft by draft. A draft is in exactly one of the three lists.
public struct LinkedBatchResult: Equatable, Sendable {
	public var approved: [LinkedBatchDraft]
	/// Edited after the card showed it: the server refused the old fingerprint, nothing was approved.
	public var changed: [LinkedBatchDraft]
	/// Any other failure: nothing was approved for it.
	public var failed: [LinkedBatchDraft]

	public init(approved: [LinkedBatchDraft] = [], changed: [LinkedBatchDraft] = [], failed: [LinkedBatchDraft] = []) {
		self.approved = approved
		self.changed = changed
		self.failed = failed
	}
}

/// One card for several drafts in a chat: the same rules as the web's batch card.
public enum LinkedDraftBatch {
	/// The most drafts one card holds. More drafts make a second card.
	public static let size = 10
	/// The most objects of one message read for drafts. A message with more keeps the rest as links.
	public static let maxLinkedDrafts = 50

	/// Splits `items` into groups of at most `size`, keeping their order.
	public static func chunks<T>(_ items: [T], size: Int = LinkedDraftBatch.size) -> [[T]] {
		guard size > 0 else { return items.isEmpty ? [] : [items] }
		return stride(from: 0, to: items.count, by: size).map { start in
			Array(items[start..<min(start + size, items.count)])
		}
	}

	/// What the agent is told after a batch tap: once, for every draft. The send tool reads each text
	/// from its object, and an edit after the tap needs approving again, as with one card.
	public static func message(for result: LinkedBatchResult) -> String {
		func line(_ draft: LinkedBatchDraft) -> String { "- \"\(draft.displayTitle)\" (object_id \(draft.objectID))" }
		let count = result.approved.count
		var parts = [
			"Approved \(count) draft\(count == 1 ? "" : "s") from the card in this chat. Send each exactly as it reads. If the send tool takes an object_id, send it passing that object_id: the approved text is read from the object, and an edit made after this needs approving again.\n"
				+ result.approved.map(line).joined(separator: "\n")
		]
		if !result.changed.isEmpty {
			parts.append(
				"Not approved, because they changed after the card showed them (show them again):\n"
					+ result.changed.map(line).joined(separator: "\n"))
		}
		if !result.failed.isEmpty {
			parts.append("Not approved, because the approval failed:\n" + result.failed.map(line).joined(separator: "\n"))
		}
		return parts.joined(separator: "\n\n")
	}
}

extension LinkedItemStore {
	/// A person's yes to each draft, at the fingerprint the card showed, one after the other through the
	/// same approval a single card uses. A draft that changed since the card was drawn is refused by
	/// the server and left out; the others still go through.
	public func approveBatch(_ drafts: [LinkedBatchDraft]) async -> LinkedBatchResult {
		var result = LinkedBatchResult()
		for draft in drafts {
			switch await approve(objectID: draft.objectID, preview: draft.preview) {
			case .approved:
				result.approved.append(draft)
			case .failed(let failure):
				if failure == .changed {
					result.changed.append(draft)
				} else {
					result.failed.append(draft)
				}
			}
		}
		return result
	}
}
