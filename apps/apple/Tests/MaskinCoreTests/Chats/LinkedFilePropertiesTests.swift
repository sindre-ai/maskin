import Foundation
import Testing

@testable import MaskinCore

@MainActor
@Suite("LinkedItemStore file properties")
struct LinkedFilePropertiesTests {
	final class PropertyFiles: FilesRemote, @unchecked Sendable {
		var summary: FileSummary?
		var attachedTitle: String?
		var summaryFails = false
		var attachedFails = false
		var summaryCalls = 0
		var attachedCalls = 0

		func file(id: String) async throws -> FileDetail { throw FileError("unused") }
		func summaries(ids: [String]) async throws -> [FileSummary] {
			summaryCalls += 1
			if summaryFails { throw FileError("You're offline.", isOffline: true) }
			return summary.map { [$0] } ?? []
		}
		func attachedObjectTitle(ofFile id: String) async throws -> String? {
			attachedCalls += 1
			if attachedFails { throw FileError("The server couldn't update tags.") }
			return attachedTitle
		}
	}

	private let made = Date(timeIntervalSince1970: 1_000)
	private let edited = Date(timeIntervalSince1970: 5_000)
	private let ref = FileReference(id: "f1", name: "a.md", mimeType: "text/markdown", sizeBytes: 12)

	private func files(createdAt: Date? = nil) -> PropertyFiles {
		let files = PropertyFiles()
		files.summary = FileSummary(
			id: "f1", name: "a.md", mimeType: "text/markdown", sizeBytes: 12, updatedAt: edited,
			createdBy: "actor-1", createdAt: createdAt)
		files.attachedTitle = "Chat redesign"
		return files
	}

	private func make(_ files: PropertyFiles) -> LinkedItemStore {
		LinkedItemStore(objects: FakeDraftsRemote(), files: files, workspaceID: { "ws-1" })
	}

	@Test("the creator, the age and the attached object are read once")
	func readsOnce() async {
		let remote = files(createdAt: made)
		let store = make(remote)
		await store.loadProperties(of: ref)
		await store.loadProperties(of: ref)
		#expect(
			store.fileProperties["f1"]
				== FileProperties(creatorID: "actor-1", createdAt: made, attachedTitle: "Chat redesign"))
		#expect(remote.summaryCalls == 1)
		#expect(remote.attachedCalls == 1)
	}

	@Test("a file with no creation date is as old as its last change")
	func fallsBackToUpdated() async {
		let store = make(files())
		await store.loadProperties(of: ref)
		#expect(store.fileProperties["f1"]?.createdAt == edited)
	}

	@Test("a file attached to nothing keeps the creator and the age")
	func notAttached() async {
		let remote = files(createdAt: made)
		remote.attachedTitle = nil
		let store = make(remote)
		await store.loadProperties(of: ref)
		#expect(store.fileProperties["f1"] == FileProperties(creatorID: "actor-1", createdAt: made, attachedTitle: nil))
	}

	@Test("a failed read of the attached object only leaves that item out")
	func attachedReadFails() async {
		let remote = files(createdAt: made)
		remote.attachedFails = true
		let store = make(remote)
		await store.loadProperties(of: ref)
		#expect(store.fileProperties["f1"] == FileProperties(creatorID: "actor-1", createdAt: made, attachedTitle: nil))
	}

	@Test("a failed read of the file holds nothing, so the next open asks again")
	func fileReadFails() async {
		let remote = files(createdAt: made)
		remote.summaryFails = true
		let store = make(remote)
		await store.loadProperties(of: ref)
		#expect(store.fileProperties["f1"] == nil)
		remote.summaryFails = false
		await store.loadProperties(of: ref)
		#expect(store.fileProperties["f1"]?.creatorID == "actor-1")
	}
}

@Suite("APIFilesRemote attached object")
struct APIFilesRemoteAttachedTests {
	private func edges(_ json: String) throws -> [EdgeDTO] {
		try APIFilesRemote.decode([EdgeDTO].self, from: Data(json.utf8))
	}

	@Test("the title is the first object that has the file attached")
	func firstObject() throws {
		let rows = try edges(
			#"[{"sourceType":"object","sourceTitle":"Chat redesign","type":"attached"},{"sourceType":"object","sourceTitle":"Other","type":"attached"}]"#
		)
		#expect(APIFilesRemote.attachedTitle(in: rows) == "Chat redesign")
	}

	@Test("a link with no title, or from another file, is skipped")
	func skipsUntitled() throws {
		let rows = try edges(
			#"[{"sourceType":"object","sourceTitle":null},{"sourceType":"file","sourceTitle":"A file"},{"sourceType":"object","sourceTitle":"  "},{"sourceType":"object","sourceTitle":" Bet "}]"#
		)
		#expect(APIFilesRemote.attachedTitle(in: rows) == "Bet")
	}

	@Test("no links means attached to nothing")
	func none() throws {
		#expect(APIFilesRemote.attachedTitle(in: try edges("[]")) == nil)
	}
}
