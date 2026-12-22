import Foundation
import Testing

@testable import MaskinCore

@Suite struct ObjectPreviewTests {
	@Test func recipientShowsNameAndAddressTogether() {
		#expect(ObjectPreview.Recipient(role: "to", name: "Mette Holm", address: "mette@northwind.dk").displayText
			== "Mette Holm <mette@northwind.dk>")
		#expect(ObjectPreview.Recipient(role: "cc", address: "dan@northwind.dk").displayText == "dan@northwind.dk")
		#expect(ObjectPreview.Recipient(role: "to", name: "Merethe Aas").displayText == "Merethe Aas")
	}

	@Test func aDraftWithAMissingFieldCannotBeApproved() {
		let complete = ObjectPreview(kind: "email", label: "Email", body: "Hi", contentHash: "h")
		let incomplete = ObjectPreview(kind: "email", label: "Email", body: "Hi", missing: ["To"], contentHash: "h")
		#expect(complete.canApprove)
		#expect(!incomplete.canApprove)
	}

	@Test func aPostKindNamesItsNetwork() {
		#expect(ObjectPreview.PostNetwork(kind: "linkedin_post") == .linkedin)
		#expect(ObjectPreview.PostNetwork(kind: "instagram_post") == .instagram)
		#expect(ObjectPreview.PostNetwork(kind: "facebook_post") == .facebook)
		#expect(ObjectPreview.PostNetwork(kind: "linkedin_message") == nil)
		#expect(ObjectPreview.PostNetwork.instagram.displayName == "Instagram")
	}

	@Test func aPostLeavesTheFileIdLineOutOfItsRows() {
		let details: [ObjectPreview.Detail] = [
			.init(label: "Posting as", value: "Magnus"), .init(label: "Images or video", value: "id-1, id-2"),
		]
		let post = ObjectPreview(kind: "linkedin_post", label: "LinkedIn post", details: details, body: "Hi", contentHash: "h")
		let email = ObjectPreview(kind: "email", label: "Email", details: details, body: "Hi", contentHash: "h")
		#expect(post.visibleMetaRows.map(\.label) == ["Posting as"])
		#expect(email.visibleMetaRows.map(\.label) == ["Posting as", "Images or video"])
	}

	@Test func mediaTellsPicturesFromVideo() {
		#expect(ObjectPreview.Media(fileId: "1", name: "a.png", mimeType: "image/png").isImage)
		#expect(ObjectPreview.Media(fileId: "2", name: "a.jpg", mimeType: "IMAGE/JPEG; charset=binary").isImage)
		#expect(!ObjectPreview.Media(fileId: "3", name: "a.pdf", mimeType: "application/pdf").isImage)
		#expect(ObjectPreview.Media(fileId: "4", name: "a.mp4", mimeType: "video/mp4").isVideo)
	}

	@Test func theFeedReadsMediaAndAuthorOfAPost() throws {
		let json = """
			{"kind":"instagram_post","label":"Instagram post","body":"Hi","content_hash":"h",
			 "media":[{"file_id":"f1","name":"slide-1.png","mime_type":"image/png"}],
			 "author":{"name":"Maskin","headline":null}}
			"""
		let dto = try JSONDecoder().decode(FeedPreviewDTO.self, from: Data(json.utf8))
		let preview = dto.model
		#expect(preview.postNetwork == .instagram)
		#expect(preview.media == [.init(fileId: "f1", name: "slide-1.png", mimeType: "image/png")])
		#expect(preview.author?.name == "Maskin")
	}

	@Test func aPreviewFromAnOlderServerHasNoMedia() throws {
		let json = #"{"kind":"linkedin_post","label":"LinkedIn post","body":"Hi","content_hash":"h"}"#
		let preview = try JSONDecoder().decode(FeedPreviewDTO.self, from: Data(json.utf8)).model
		#expect(preview.media == nil)
		#expect(preview.author == nil)
	}
}
