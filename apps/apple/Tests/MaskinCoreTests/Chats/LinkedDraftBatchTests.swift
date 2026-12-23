import Foundation
import Testing

@testable import MaskinCore

/// Drafts that approve at the hash they were shown, except the ones listed as edited since.
final class FakeBatchRemote: ObjectDraftsRemote, @unchecked Sendable {
	private let lock = NSLock()
	private var _approved: [String] = []
	var editedSince: Set<String> = []

	var approved: [String] { lock.withLock { _approved } }

	func preview(for id: String, delivery: ObjectPreview.Delivery? = nil) -> ObjectPreview {
		ObjectPreview(
			kind: "linkedin_message", label: "LinkedIn message", body: "Hej \(id)",
			contentHash: editedSince.contains(id) ? "new-\(id)" : "hash-\(id)", delivery: delivery)
	}

	func detail(objectId: String) async throws -> ObjectDetail {
		ObjectDetail(
			object: WorkObject(id: objectId, type: "task", title: "Draft \(objectId)", content: "Hej \(objectId)", status: "todo"),
			workspaceId: "ws-1", preview: preview(for: objectId))
	}

	func approve(objectId: String, contentHash: String, idempotencyKey: String) async throws -> ObjectPreview {
		if contentHash != "hash-\(objectId)" || editedSince.contains(objectId) { throw ObjectApprovalError.changed }
		lock.withLock { _approved.append(objectId) }
		return preview(for: objectId, delivery: .approved)
	}
}

@Suite("LinkedDraftBatch")
struct LinkedDraftBatchLogicTests {
	private func draft(_ id: String) -> LinkedBatchDraft {
		LinkedBatchDraft(
			objectID: id, title: "Draft \(id)",
			preview: ObjectPreview(kind: "linkedin_message", label: "LinkedIn message", body: "Hej", contentHash: "hash-\(id)"))
	}

	@Test("17 drafts make two cards, of 10 and 7, in order")
	func chunking() {
		let ids = (1...17).map { "d\($0)" }
		let cards = LinkedDraftBatch.chunks(ids)
		#expect(cards.map(\.count) == [10, 7])
		#expect(cards.flatMap { $0 } == ids)
		#expect(LinkedDraftBatch.chunks([String]()).isEmpty)
	}

	@Test("the agent is told once, naming approved drafts and those left out")
	func message() {
		let text = LinkedDraftBatch.message(
			for: LinkedBatchResult(approved: [draft("1"), draft("3")], changed: [draft("2")], failed: [draft("4")]))
		#expect(text.contains("Approved 2 drafts"))
		#expect(text.contains("\"Draft 1\" (object_id 1)"))
		#expect(text.contains("\"Draft 3\" (object_id 3)"))
		#expect(text.contains("changed after the card showed them"))
		#expect(text.contains("\"Draft 2\" (object_id 2)"))
		#expect(text.contains("the approval failed"))
		#expect(text.contains("\"Draft 4\" (object_id 4)"))
	}

	@Test("a draft with no title is told as Untitled")
	func untitled() {
		var untitled = draft("1")
		untitled.title = "  "
		#expect(untitled.displayTitle == "Untitled")
	}
}

@MainActor
@Suite("LinkedItemStore batch approval")
struct LinkedDraftBatchStoreTests {
	private func batch(_ remote: FakeBatchRemote, _ ids: [String]) -> [LinkedBatchDraft] {
		ids.map { LinkedBatchDraft(objectID: $0, title: "Draft \($0)", preview: remote.preview(for: $0)) }
	}

	@Test("each draft is approved at the fingerprint it showed")
	func approvesAll() async {
		let remote = FakeBatchRemote()
		let store = LinkedItemStore(objects: remote, files: FakeLinkedFiles(), workspaceID: { "ws-1" })
		let result = await store.approveBatch(batch(remote, ["a", "b", "c"]))
		#expect(result.approved.map(\.objectID) == ["a", "b", "c"])
		#expect(result.changed.isEmpty)
		#expect(result.failed.isEmpty)
		#expect(remote.approved == ["a", "b", "c"])
	}

	@Test("a draft edited after the card was drawn is left out and the others go through")
	func changedIsLeftOut() async {
		let remote = FakeBatchRemote()
		let store = LinkedItemStore(objects: remote, files: FakeLinkedFiles(), workspaceID: { "ws-1" })
		let shown = batch(remote, ["a", "b", "c"])
		remote.editedSince = ["b"]
		let result = await store.approveBatch(shown)
		#expect(result.approved.map(\.objectID) == ["a", "c"])
		#expect(result.changed.map(\.objectID) == ["b"])
		#expect(remote.approved == ["a", "c"])
	}
}
