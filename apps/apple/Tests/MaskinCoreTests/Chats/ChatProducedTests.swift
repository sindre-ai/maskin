import Foundation
import Testing

@testable import MaskinCore

private let uuidA = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
private let uuidB = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
private let uuidFile = "cccccccc-cccc-cccc-cccc-cccccccccccc"

private func session(
	_ id: String = "s1", actor: String = "relay", start: TimeInterval = 0, end: TimeInterval? = 100
) -> ChatAgentSession {
	ChatAgentSession(
		id: id, actorID: actor, status: end == nil ? .running : .completed,
		startedAt: chatT0.addingTimeInterval(start), completedAt: end.map { chatT0.addingTimeInterval($0) })
}

private func event(
	_ entity: String, _ id: String, action: String = "created", by actor: String = "relay",
	at offset: TimeInterval = 10, title: String? = nil, name: String? = nil
) -> ChatSessionEvent {
	ChatSessionEvent(
		actorID: actor, action: action, entityType: entity, entityID: id,
		createdAt: chatT0.addingTimeInterval(offset), title: title, name: name, mimeType: "text/markdown",
		sizeBytes: 12)
}

@Suite("Chat produced items")
struct ChatProducedTests {
	@Test("the window runs from the first start to the last end, open while a session is running")
	func window() {
		#expect(ChatProduced.window(of: []) == nil)
		#expect(ChatProduced.window(of: [ChatAgentSession(id: "s", actorID: "a", status: .pending)]) == nil)
		let closed = ChatProduced.window(of: [session("a", start: 5, end: 20), session("b", start: 10, end: 90)])
		#expect(closed == .init(after: chatT0.addingTimeInterval(5), before: chatT0.addingTimeInterval(90)))
		let open = ChatProduced.window(of: [session("a", start: 5, end: 20), session("b", start: 10, end: nil)])
		#expect(open == .init(after: chatT0.addingTimeInterval(5), before: nil))
	}

	@Test("objects and files the chat's agents made during a session are listed once each")
	func lists() {
		let events = [
			event("task", uuidA, title: "Write the brief"),
			event("task", uuidA, action: "status_changed"),
			event("bet", uuidB, action: "updated"),
			event("file", uuidFile, name: "plan.md"),
		]
		let items = ChatProduced.items(in: events, sessions: [session()])
		#expect(items.map(\.id) == ["object:\(uuidA)", "object:\(uuidB)", "file:\(uuidFile)"])
		#expect(items[0].title == "Write the brief")
		#expect(items[2].isFile && items[2].title == "plan.md" && items[2].sizeBytes == 12)
	}

	@Test("other actors, times outside every session, and other kinds of event are left out")
	func filters() {
		let events = [
			event("task", uuidA, by: "someone-else"),
			event("task", uuidA, at: 500),
			event("task", uuidA, at: -5),
			event("comment", uuidA),
			event("task", uuidA, action: "deleted"),
			event("file", uuidFile, action: "status_changed"),
			event("task", uuidB),
		]
		#expect(ChatProduced.items(in: events, sessions: [session()]).map(\.id) == ["object:\(uuidB)"])
	}

	@Test("an event after a running session started counts, since that session has no end")
	func openEnded() {
		let events = [event("task", uuidA, at: 5_000)]
		#expect(ChatProduced.items(in: events, sessions: [session(end: nil)]).count == 1)
	}

	@Test("an item a message already links to is not listed again")
	func unlinked() {
		let events = [event("task", uuidA), event("file", uuidFile, name: "plan.md")]
		let items = ChatProduced.items(in: events, sessions: [session()])
		#expect(ChatProduced.unlinked(items, linkedKeys: ["object:\(uuidA)"]).map(\.id) == ["file:\(uuidFile)"])
	}

	@Test("the row shows what the lookup found, then what the event said, then a plain fallback")
	func display() {
		let item = ChatProducedItem(target: LinkedTarget(kind: .object, uuid: uuidA), entityType: "task", title: nil)
		#expect(item.display(resolved: nil) == ("Untitled task", "Task"))
		let named = ChatProducedItem(target: item.target, entityType: "task", title: "  From the event ")
		#expect(named.display(resolved: nil) == ("From the event", "Task"))
		let object = LinkedObject(
			target: item.target, type: "task", kindLabel: "Task", title: "Looked up", status: "todo")
		#expect(named.display(resolved: .object(object)) == ("Looked up", "Task"))
		#expect(named.display(resolved: .deleted(item.target)) == ("From the event", "Deleted"))
		let file = ChatProducedItem(
			target: LinkedTarget(kind: .file, uuid: uuidFile), entityType: "file", title: nil,
			mimeType: "text/markdown")
		#expect(file.display(resolved: nil) == ("Untitled file", "text/markdown"))
	}
}

@MainActor
@Suite("Chat store produced items")
struct ChatStoreProducedTests {
	@Test("opening the Overview reads the events for the chat's session window")
	func refresh() async {
		let h = ChatHarness(detail: chatConvo("c1", participants: [chatMe, chatRelay]))
		await h.api.setSessions([session()])
		await h.api.setSessionEvents([event("task", uuidA, title: "Write the brief")])
		await h.store.start()
		await h.store.refreshProduced()
		#expect(h.store.producedItems.map(\.id) == ["object:\(uuidA)"])
		let requests = await h.api.sessionEventRequests
		#expect(requests.count == 1)
		#expect(requests[0].after < chatT0 && requests[0].before! > chatT0.addingTimeInterval(100))
		#expect(!h.store.isLoadingProduced)
	}

	@Test("a chat with no session reads nothing, and a failed read keeps what was shown")
	func emptyAndFailure() async {
		let h = ChatHarness(detail: chatConvo("c1", participants: [chatMe, chatRelay]))
		await h.store.start()
		await h.store.refreshProduced()
		#expect(h.store.producedItems.isEmpty)
		#expect(await h.api.sessionEventRequests.isEmpty)

		await h.api.setSessions([session()])
		await h.api.setSessionEvents([event("task", uuidA)])
		await h.store.refreshProduced()
		#expect(h.store.producedItems.count == 1)
		await h.api.setFailSessionEvents(true)
		await h.store.refreshProduced()
		#expect(h.store.producedItems.count == 1)
	}
}
