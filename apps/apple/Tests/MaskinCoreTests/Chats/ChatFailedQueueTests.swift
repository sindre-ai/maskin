import Foundation
import Testing

@testable import MaskinCore

/// The failed-send queue keeps every message the server refused so the person never loses their
/// words. These cover the three things a long-lived queue must do: be read off the main thread, hold
/// a bounded number of rows in memory, and still lose nothing.
@MainActor
@Suite("Failed send queue")
struct ChatFailedQueueTests {
	private let limit = ChatSendQueue.failedMemoryLimit

	private func scratchFile() -> URL {
		FileManager.default.temporaryDirectory
			.appendingPathComponent("failed-queue-\(UUID().uuidString).json")
	}

	private func cleanUp(_ file: URL) {
		try? FileManager.default.removeItem(at: file)
		try? FileManager.default.removeItem(at: FailedOverflow.url(beside: file))
	}

	private func row(_ n: Int) -> FailedRow {
		FailedRow(
			PendingChatSend(
				id: "m\(n)", conversationID: "c1", content: "words \(n)", metadata: nil,
				afterServerID: nil, createdAt: Date(timeIntervalSince1970: Double(n)),
				state: .failed("Rejected."), thread: nil))
	}

	/// What an older build left behind: every refused row in the one array file.
	private func writeLegacyFile(_ file: URL, count: Int) throws {
		try JSONEncoder().encode((0..<count).map(row)).write(to: file)
	}

	private func queue(_ file: URL) -> ChatSendQueue {
		ChatSendQueue(
			outbox: Outbox(
				fileURL: temporaryOutboxFile(), executor: ScriptedExecutor(), workspaceId: { "ws-1" }),
			failedFileURL: file)
	}

	/// The ids of the rows waiting in the overflow file, oldest first.
	private func overflowIDs(_ file: URL) throws -> [String] {
		let url = FailedOverflow.url(beside: file)
		guard FileManager.default.fileExists(atPath: url.path) else { return [] }
		let text = try String(contentsOf: url, encoding: .utf8)
		return try text.split(separator: "\n").map {
			try JSONDecoder().decode(FailedRow.self, from: Data($0.utf8)).payload.clientID
		}
	}

	private func windowIDs(_ file: URL) throws -> [String] {
		guard let data = try? Data(contentsOf: file) else { return [] }
		return try JSONDecoder().decode([FailedRow].self, from: data).map(\.payload.clientID)
	}

	@Test("the saved file is read after launch, not inside the initializer")
	func loadsOffTheInitializer() async throws {
		let file = scratchFile()
		defer { cleanUp(file) }
		try writeLegacyFile(file, count: 3)

		let q = queue(file)
		#expect(!q.failedLoaded, "nothing is read before the first suspension of the main thread")
		#expect(q.failed.isEmpty)

		await q.waitForFailedLoad()
		#expect(q.failedLoaded)
		#expect(q.failed.map(\.id) == ["m0", "m1", "m2"])
	}

	@Test("a queue with no file is ready at once")
	func noFileIsLoaded() {
		let q = ChatSendQueue(
			outbox: Outbox(
				fileURL: temporaryOutboxFile(), executor: ScriptedExecutor(), workspaceId: { "ws-1" }))
		#expect(q.failedLoaded)
	}

	@Test("a file longer than the limit keeps the newest rows in memory and the rest on disk")
	func largeFileIsBounded() async throws {
		let file = scratchFile()
		defer { cleanUp(file) }
		let total = limit + 70
		try writeLegacyFile(file, count: total)

		let q = queue(file)
		await q.waitForFailedLoad()

		#expect(q.failed.count == limit)
		#expect(q.failed.first?.id == "m70")
		#expect(q.failed.last?.id == "m\(total - 1)")
		// Every word is still somewhere: 70 older rows in the overflow file, the newest in the window file.
		#expect(try overflowIDs(file) == (0..<70).map { "m\($0)" })
		#expect(try windowIDs(file) == (70..<total).map { "m\($0)" })
	}

	@Test("deleting rows brings the older ones back, so none stay out of reach")
	func olderRowsComeBack() async throws {
		let file = scratchFile()
		defer { cleanUp(file) }
		let total = limit + 70
		try writeLegacyFile(file, count: total)
		let q = queue(file)
		await q.waitForFailedLoad()

		for n in (total - 10)..<total { q.discard("m\(n)") }
		#expect(await eventually { q.failed.count == limit && q.failed.first?.id == "m60" })

		#expect(q.failed.map(\.id) == (60..<(total - 10)).map { "m\($0)" })
		#expect(try overflowIDs(file) == (0..<60).map { "m\($0)" })
		#expect(try windowIDs(file) == (60..<(total - 10)).map { "m\($0)" })

		// Retrying frees room the same way: the newest older row (m59) comes back.
		q.retry("m100")
		#expect(await eventually { q.failed.first?.id == "m59" })
		#expect(try overflowIDs(file) == (0..<59).map { "m\($0)" })
	}

	@Test("clearing every row brings the whole backlog back, then nothing is left on disk")
	func drainsToEmpty() async throws {
		let file = scratchFile()
		defer { cleanUp(file) }
		let total = limit + 20
		try writeLegacyFile(file, count: total)
		let q = queue(file)
		await q.waitForFailedLoad()

		var seen = Set<String>()
		while !q.failed.isEmpty {
			let batch = q.failed.map(\.id)
			seen.formUnion(batch)
			for id in batch { q.discard(id) }
			_ = await eventually { q.failed.count == min(self.limit, total - seen.count) }
		}

		#expect(seen == Set((0..<total).map { "m\($0)" }))
		#expect(try overflowIDs(file).isEmpty)
		#expect(!FileManager.default.fileExists(atPath: file.path))
	}

	@Test("refused sends past the limit move to the overflow file instead of piling up in memory")
	func newFailuresSpill() async throws {
		let file = scratchFile()
		defer { cleanUp(file) }
		let h = ChatHarness(failedFile: file)
		await h.queue.waitForFailedLoad()
		let total = limit + 5
		await h.api.failNextSends(
			Array(repeating: ChatsHTTPError(status: 422, message: "Rejected."), count: total))
		for n in 0..<total {
			_ = try h.queue.send(conversationID: "c1", content: "words \(n)", afterServerID: nil, clientID: "m\(n)")
		}

		#expect(await eventually { (try? self.overflowIDs(file).count) == 5 && h.queue.failed.count == self.limit })
		#expect(try overflowIDs(file) == (0..<5).map { "m\($0)" })
		#expect(h.queue.failed.first?.id == "m5")
		#expect(try windowIDs(file) == (5..<total).map { "m\($0)" })
	}

	@Test("sign-out removes the overflow file too")
	func signOutRemovesOverflow() throws {
		let directory = FileManager.default.temporaryDirectory
			.appendingPathComponent("failed-signout-\(UUID().uuidString)", isDirectory: true)
		defer { try? FileManager.default.removeItem(at: directory) }
		let file = ChatSendQueue.failedFileURL(actorId: "a1", directory: directory)
		#expect(FailedOverflow(beside: file).append([row(1)]))
		try writeLegacyFile(file, count: 1)
		#expect(FileManager.default.fileExists(atPath: file.path))
		#expect(FileManager.default.fileExists(atPath: FailedOverflow.url(beside: file).path))

		ChatSendQueue.deletePersistedFailures(actorId: "a1", directory: directory)

		#expect(!FileManager.default.fileExists(atPath: file.path))
		#expect(!FileManager.default.fileExists(atPath: FailedOverflow.url(beside: file).path))
	}
}
