import Foundation
import Testing

@testable import MaskinCore

/// A LinkedIn post whose description carries a header above the post: the preview, and so the
/// fingerprint, hold only the text between the POST and MEDIA lines, as the server computes them.
final class FakePostRemote: ObjectDraftsRemote, @unchecked Sendable {
	static let header = "Account: Magnus\nAngle: demand\n"
	static let footer = "\n--- MEDIA ---\nnone"
	private let lock = NSLock()
	private var _text: String
	private var _saves: [String] = []
	private var _approvedHashes: [String] = []

	init(text: String = "Old text") { _text = text }

	var content: String { lock.withLock { Self.header + "--- POST ---\n" + _text + Self.footer } }
	var saves: [String] { lock.withLock { _saves } }
	var approvedHashes: [String] { lock.withLock { _approvedHashes } }
	var hash: String { lock.withLock { "post|\(_text)" } }

	func preview(delivery: ObjectPreview.Delivery? = nil) -> ObjectPreview {
		lock.withLock {
			ObjectPreview(
				kind: "linkedin_post", label: "LinkedIn post", body: _text, contentHash: "post|\(_text)",
				delivery: delivery)
		}
	}

	func detail(objectId: String) async throws -> ObjectDetail {
		ObjectDetail(
			object: WorkObject(id: objectId, type: "task", title: "Post", content: content, status: "todo"),
			workspaceId: "ws-1", preview: preview())
	}

	func save(objectId: String, content: String?, subject: String?, idempotencyKey: String) async throws {
		guard let content else { return }
		lock.withLock {
			_saves.append(content)
			let start = content.range(of: "--- POST ---\n")!.upperBound
			let end = content.range(of: "\n--- MEDIA ---")!.lowerBound
			_text = String(content[start..<end])
		}
	}

	func approve(objectId: String, contentHash: String, idempotencyKey: String) async throws -> ObjectPreview {
		lock.withLock { _approvedHashes.append(contentHash) }
		if contentHash != hash { throw ObjectApprovalError.changed }
		return preview(delivery: .approved)
	}
}

/// Editing a draft in the chat card: the edit is saved, then the text as saved is approved.
@MainActor
@Suite("LinkedItemStore draft editing")
struct LinkedDraftEditTests {
	private func makeStore(_ remote: any ObjectDraftsRemote) -> LinkedItemStore {
		LinkedItemStore(objects: remote, files: FakeLinkedFiles(), workspaceID: { "ws-1" })
	}

	private func shown(_ remote: FakeReviewRemote) -> ObjectPreview {
		ObjectPreview(
			kind: "email", label: "Email", subject: remote.subject, body: remote.content, contentHash: remote.hash)
	}

	@Test("an edited email is saved first, then approved with the fingerprint of the saved text")
	func saveThenApprove() async {
		let remote = FakeReviewRemote()
		let store = makeStore(remote)
		let result = await store.approve(
			objectID: "o1", preview: shown(remote), edit: DraftEdit(body: "Hi Mette, edited", subject: "Following up"))
		guard case .approved(let approved) = result else {
			Issue.record("not approved: \(result)")
			return
		}
		#expect(approved.delivery == .approved)
		#expect(remote.log == ["save:Hi Mette, edited:-", "approve:Following up|Hi Mette, edited"])
		#expect(store.phase(of: "o1") == nil)
	}

	@Test("an edited subject goes to the subject field")
	func subjectEdit() async {
		let remote = FakeReviewRemote()
		let store = makeStore(remote)
		_ = await store.approve(
			objectID: "o1", preview: shown(remote), edit: DraftEdit(body: "Hi Mette", subject: "Thursday"))
		#expect(remote.log == ["save:-:Thursday", "approve:Thursday|Hi Mette"])
	}

	@Test("text left as shown is a plain approval and saves nothing")
	func untouched() async {
		let remote = FakeReviewRemote()
		let store = makeStore(remote)
		let result = await store.approve(
			objectID: "o1", preview: shown(remote), edit: DraftEdit(body: "Hi Mette", subject: "Following up"))
		guard case .approved = result else {
			Issue.record("not approved: \(result)")
			return
		}
		#expect(remote.log == ["approve:Following up|Hi Mette"])
	}

	@Test("a draft that changed under the reader is neither saved over nor approved")
	func changedUnderTheReader() async {
		let remote = FakeReviewRemote()
		let store = makeStore(remote)
		let before = shown(remote)
		remote.content = "The agent rewrote this"
		let result = await store.approve(
			objectID: "o1", preview: before, edit: DraftEdit(body: "My edit", subject: "Following up"))
		#expect(result == .failed(.changed))
		#expect(remote.log.isEmpty)
		#expect(remote.content == "The agent rewrote this")
		#expect(store.phase(of: "o1") == .failed(ObjectApprovalError.changed.message))
	}

	@Test("a retry after a failed approval keeps the edit and does not save twice")
	func retryDoesNotSaveTwice() async {
		let remote = FakeReviewRemote()
		remote.approveError = ObjectApprovalError.offline
		let store = makeStore(remote)
		let before = shown(remote)
		let edit = DraftEdit(body: "Edited and kept", subject: "Following up")
		#expect(await store.approve(objectID: "o1", preview: before, edit: edit) == .failed(.offline))
		let result = await store.approve(objectID: "o1", preview: before, edit: edit)
		guard case .approved = result else {
			Issue.record("not approved: \(result)")
			return
		}
		#expect(remote.log.filter { $0.hasPrefix("save:") }.count == 1)
		#expect(remote.log.last == "approve:Following up|Edited and kept")
	}

	@Test("a LinkedIn post with a header changes only the text between the markers")
	func headerPost() async {
		let remote = FakePostRemote()
		let store = makeStore(remote)
		let before = remote.preview()
		let result = await store.approve(
			objectID: "o1", preview: before, edit: DraftEdit(body: "New text"))
		guard case .approved = result else {
			Issue.record("not approved: \(result)")
			return
		}
		#expect(remote.saves == [FakePostRemote.header + "--- POST ---\nNew text" + FakePostRemote.footer])
		#expect(remote.approvedHashes == ["post|New text"])
	}

	@Test("a remote that cannot save refuses the edit and approves nothing")
	func noSave() async {
		let remote = FakeDraftsRemote()
		remote.set(
			.success(
				ObjectDetail(
					object: WorkObject(id: "o1", type: "task", title: "T", content: "Hello", status: "draft"),
					workspaceId: "ws-1",
					preview: ObjectPreview(kind: "email", label: "Email", body: "Hello", contentHash: "h1"))),
			for: "o1")
		let store = makeStore(remote)
		let result = await store.approve(
			objectID: "o1", preview: ObjectPreview(kind: "email", label: "Email", body: "Hello", contentHash: "h1"),
			edit: DraftEdit(body: "Hello there", subject: ""))
		guard case .failed = result else {
			Issue.record("expected a failure: \(result)")
			return
		}
		#expect(remote.approveCalls.isEmpty)
	}

	@Test("the reason Approve is off: a missing subject, then missing text, else none")
	func blockedReason() {
		#expect(DraftEdit(body: "Hi", subject: "").blockedReason(isEmail: true) == "Add a subject to approve.")
		#expect(DraftEdit(body: "Hi", subject: nil).blockedReason(isEmail: true) == "Add a subject to approve.")
		#expect(DraftEdit(body: "  ", subject: "Hello").blockedReason(isEmail: true) == "Add some text to approve.")
		#expect(DraftEdit(body: "").blockedReason(isEmail: false) == "Add some text to approve.")
		#expect(DraftEdit(body: "Hi", subject: "Hello").blockedReason(isEmail: true) == nil)
		#expect(DraftEdit(body: "Hi").blockedReason(isEmail: false) == nil)
	}
}

@Suite("Post limit")
struct PostLimitTests {
	@Test("a post over its network's limit cannot be approved, and says by how much")
	func overLimit() {
		let within = DraftEdit(body: String(repeating: "a", count: 2200))
		let over = DraftEdit(body: String(repeating: "a", count: 2203))
		#expect(within.isApprovable(isEmail: false, limit: 2200))
		#expect(within.blockedReason(isEmail: false, limit: 2200) == nil)
		#expect(!over.isApprovable(isEmail: false, limit: 2200))
		#expect(over.charactersOver(limit: 2200) == 3)
		#expect(over.blockedReason(isEmail: false, limit: 2200) == "This is 3 characters over the limit. Shorten it to approve.")
	}

	@Test("no limit is never over, and an empty text still asks for text")
	func noLimit() {
		#expect(DraftEdit(body: String(repeating: "a", count: 100_000)).isApprovable(isEmail: false))
		#expect(DraftEdit(body: "  ").blockedReason(isEmail: false, limit: 10) == "Add some text to approve.")
	}

	@Test("the length is counted in UTF-16 units, as the server counts it")
	func utf16() {
		// An emoji is one character to a reader and two UTF-16 units to the server.
		let edit = DraftEdit(body: "😀😀😀")
		#expect(edit.charactersOver(limit: 4) == 2)
	}

	@Test("the chat card holds Approve over the limit with the same words")
	func channelLine() {
		let post = ObjectPreview(kind: "instagram_post", label: "Instagram post", body: "x", contentHash: "h", maxLength: 2200)
		let channel = DraftCardChannel(preview: post)
		#expect(channel.blockedLine(body: "abcdef", subject: nil, limit: 4) == "This is 2 characters over the limit. Shorten it to approve.")
		#expect(channel.blockedLine(body: "abcd", subject: nil, limit: 4) == nil)
	}

	@Test("a post draft in For You carries its limit, its preview and the network's name")
	func reviewDraft() {
		let preview = ObjectPreview(
			kind: "facebook_post", label: "Facebook post", body: "Hello", contentHash: "h", maxLength: 5)
		let card = ForYouCard(
			id: "card-1", objectTitle: "Post", objectType: "task", latestEventId: 10,
			mention: ForYouMention(
				eventId: 5, actorId: "agent-1", content: "ask",
				decision: DecisionPrompt(
					title: "Post?", summary: "s", ask: "a", options: [DecisionOption(label: "Post", recommended: true)],
					draft: DecisionDraft(label: "Post", body: "Hello", objectId: "o1", preview: preview))),
			rank: 0)
		let drafts = ReviewDraft.drafts(in: card, agentName: "Relay")
		#expect(drafts.first?.maxLength == 5)
		#expect(drafts.first?.isPost == true)
		#expect(drafts.first?.postPreview?.postNetwork == .facebook)
		#expect(drafts.first?.sentText == "Approved. You publish it yourself.")
		#expect(drafts.first?.sendingText == "Approving…")
	}

	@Test("a LinkedIn post in For You still says posted, because it is")
	func linkedinReceipt() {
		let draft = ReviewDraft(
			objectId: "o1", target: DecisionTarget(entityId: "e1"), kind: "linkedin_post",
			kindLabel: "LinkedIn post", label: "Post", body: "Hi", contentHash: "h")
		#expect(draft.sentText == "Posted to LinkedIn.")
		#expect(draft.sendingText == "Posting to LinkedIn…")
	}
}
