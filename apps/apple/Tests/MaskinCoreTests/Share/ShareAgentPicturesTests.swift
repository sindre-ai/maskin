import Foundation
import Testing

@testable import MaskinCore

private func cache() -> (ShareAgentPictures, URL) {
	let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pics-\(UUID().uuidString)")
	return (ShareAgentPictures(directory: dir), dir)
}

private func agent(_ id: String, picture: String? = nil) -> ShareAgent {
	ShareAgent(id: id, name: id, pictureURL: picture.flatMap { URL(string: "https://maskin.io\($0)") })
}

@Suite("ShareAgentPictures")
struct ShareAgentPicturesTests {
	@Test("saves the picture of an agent that has one and serves the saved file")
	func saves() async throws {
		let (pictures, _) = cache()
		let withPicture = agent("a", picture: "/p/a.png?v=1")
		await pictures.refresh(agents: [withPicture, agent("b")]) { _ in Data([1, 2, 3]) }
		let url = try #require(pictures.localURL(for: withPicture))
		#expect(url.isFileURL)
		#expect(pictures.displayURL(for: withPicture) == url)
		#expect(pictures.localURL(for: agent("b")) == nil)
	}

	@Test("before it is saved the sheet draws the picture's own address")
	func fallsBackToAddress() {
		let (pictures, _) = cache()
		let a = agent("a", picture: "/p/a.png?v=1")
		#expect(pictures.displayURL(for: a) == a.pictureURL)
	}

	@Test("a new picture address replaces the old file, a gone agent's file is removed")
	func replacesAndPrunes() async throws {
		let (pictures, dir) = cache()
		await pictures.refresh(agents: [agent("a", picture: "/p/a.png?v=1"), agent("gone", picture: "/p/g.png")]) { _ in
			Data([1])
		}
		await pictures.refresh(agents: [agent("a", picture: "/p/a.png?v=2")]) { _ in Data([2]) }
		let names = try FileManager.default.contentsOfDirectory(atPath: dir.path)
		#expect(names.count == 1)
		#expect(pictures.localURL(forAgentID: "a") != nil)
		#expect(pictures.localURL(forAgentID: "gone") == nil)
	}

	@Test("a failed download or an oversized picture is skipped, never a half file")
	func skipsBad() async {
		let (pictures, _) = cache()
		let a = agent("a", picture: "/p/a.png")
		await pictures.refresh(agents: [a]) { _ in throw URLError(.notConnectedToInternet) }
		#expect(pictures.localURL(for: a) == nil)
		await pictures.refresh(agents: [a]) { _ in Data(count: ShareAgentPictures.maxBytes + 1) }
		#expect(pictures.localURL(for: a) == nil)
	}

	@Test("an odd agent id cannot leave the folder")
	func safeNames() async throws {
		let (pictures, dir) = cache()
		await pictures.refresh(agents: [agent("../../x", picture: "/p/x.png")]) { _ in Data([1]) }
		let names = try FileManager.default.contentsOfDirectory(atPath: dir.path)
		#expect(names.count == 1)
		#expect(!(names[0].contains("/")))
	}
}
