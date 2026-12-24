import Foundation
import MaskinAPI
import Testing

@testable import MaskinCore

@Suite("Pasting an address over words") struct LinkAddressTests {
	@Test func aWebAddressKeepsItsScheme() {
		#expect(LinkAddress.normalized("https://maskin.io/docs") == "https://maskin.io/docs")
		#expect(LinkAddress.normalized("  http://maskin.io\n") == "http://maskin.io")
	}

	@Test func aBareDomainGetsHttps() {
		#expect(LinkAddress.normalized("maskin.io/docs") == "https://maskin.io/docs")
		#expect(LinkAddress.normalized("docs.maskin.io:8080/x?y=1") == "https://docs.maskin.io:8080/x?y=1")
	}

	@Test func aMailAddressIsAccepted() {
		#expect(LinkAddress.normalized("mailto:sam@maskin.io") == "mailto:sam@maskin.io")
		#expect(LinkAddress.normalized("mailto:") == nil)
	}

	@Test func anythingElseIsNotAnAddress() {
		#expect(LinkAddress.normalized("hello") == nil)
		#expect(LinkAddress.normalized("notes.t") == nil)
		#expect(LinkAddress.normalized("ftp://maskin.io") == nil)
		#expect(LinkAddress.normalized("javascript:alert(1)") == nil)
		#expect(LinkAddress.normalized("tel:+4512345678") == nil)
		#expect(LinkAddress.normalized("see https://maskin.io") == nil)
		#expect(LinkAddress.normalized("https://maskin.io/a)b") == nil)
	}

	@Test func onlyOneAddressAndNothingElseCountsAsPasted() {
		#expect(LinkAddress.pasted("https://maskin.io\n") == "https://maskin.io")
		#expect(LinkAddress.pasted("https://maskin.io https://maskin.io/x") == nil)
		#expect(LinkAddress.pasted("https://maskin.io\nhttps://maskin.io/x") == nil)
		#expect(LinkAddress.pasted(nil) == nil)
	}
}

@Suite("Link edits in the message text") struct MarkdownLinkEditTests {
	@Test func selectedWordsBecomeTheLinkAndStaySelected() {
		let edit = MarkdownFormatting.linkSelection("see the docs now", selection: 8..<12, address: "https://x.com")
		#expect(edit?.text == "see the [docs](https://x.com) now")
		#expect(edit?.selection == 9..<13)
	}

	@Test func theLinkButtonStillSelectsItsPlaceholder() {
		let edit = MarkdownFormatting.apply(.link, to: "see docs", selection: 4..<8)
		#expect(edit.text == "see [docs](url)")
		#expect(edit.selection == 11..<14)
	}

	@Test func aSelectionInsideALinkGetsTheNewAddress() {
		let text = "a [b](https://old.com) c"
		let edit = MarkdownFormatting.linkSelection(text, selection: 3..<4, address: "https://new.com")
		#expect(edit?.text == "a [b](https://new.com) c")
		#expect(edit?.selection == 3..<4)
	}

	@Test func aCaretInTheAddressIsNotInTheLink() {
		#expect(MarkdownFormatting.link(in: "a [b](https://old.com) c", selection: 10..<10) == nil)
		#expect(MarkdownFormatting.link(in: "a [b](https://old.com) c", selection: 3..<3)?.address == "https://old.com")
	}

	@Test func nothingSelectedOrBracketsInTheWordsDoNotLink() {
		#expect(MarkdownFormatting.linkSelection("plain words", selection: 3..<3, address: "https://x.com") == nil)
		#expect(MarkdownFormatting.linkSelection("two\nlines", selection: 0..<9, address: "https://x.com") == nil)
		#expect(MarkdownFormatting.linkSelection("a [b] c", selection: 0..<7, address: "https://x.com") == nil)
	}

	@Test func removingALinkLeavesTheWordsSelected() {
		let text = "a [b](https://old.com) c"
		let link = MarkdownFormatting.link(in: text, selection: 3..<4)
		#expect(link != nil)
		let edit = MarkdownFormatting.removeLink(text, link!)
		#expect(edit.text == "a b c")
		#expect(edit.selection == 2..<3)
	}
}

@MainActor
@Suite("Paste-to-link in the composer") struct ComposerPasteLinkTests {
	private func model(_ text: String, selection: Range<Int>?) -> ChatComposerModel {
		let model = ChatComposerModel(uploader: nil, selfActorID: "me")
		model.text = text
		model.selection = selection
		return model
	}

	@Test func anAddressOverSelectedWordsLinksThemAndOpensTheBar() {
		let m = model("click here now", selection: 6..<10)
		#expect(m.pasteLink("https://maskin.io"))
		#expect(m.text == "click [here](https://maskin.io) now")
		#expect(m.selection == 7..<11)
		#expect(m.linkBarOpen)
		#expect(m.linkBar?.address == "https://maskin.io")
		#expect(m.pastedLink?.address == "https://maskin.io")
	}

	@Test func withNothingSelectedItPastesAsText() {
		let m = model("click here now", selection: 6..<6)
		#expect(!m.pasteLink("https://maskin.io"))
		#expect(m.text == "click here now")
		#expect(!m.linkBarOpen)
	}

	@Test func withoutAReportedSelectionItNeverLinks() {
		let m = model("click here now", selection: nil)
		#expect(!m.pasteLink("https://maskin.io"))
		#expect(m.text == "click here now")
	}

	@Test func textThatIsNotOneAddressPastesAsText() {
		let m = model("click here now", selection: 6..<10)
		#expect(!m.pasteLink("two words"))
		#expect(!m.pasteLink("https://a.com https://b.com"))
		#expect(m.text == "click here now")
	}

	@Test func theBarClosesWhenTheSelectionLeavesAndComesBackOnATap() {
		let m = model("click here now", selection: 6..<10)
		m.pasteLink("https://maskin.io")
		m.selection = 0..<0
		m.selectionMoved()
		#expect(!m.linkBarOpen)
		m.selection = 8..<8
		m.selectionMoved()
		#expect(m.linkBarOpen)
	}

	@Test func typingInsideTheWordsDoesNotReopenTheBar() {
		let m = model("click here now", selection: 6..<10)
		m.pasteLink("https://maskin.io")
		m.closeLinkBar()
		m.selection = 8..<8
		m.selectionMoved()
		m.closeLinkBar()
		m.text += "!"
		m.selectionMoved()
		#expect(!m.linkBarOpen)
	}

	@Test func applyingAnotherAddressChangesTheLink() {
		let m = model("click here now", selection: 6..<10)
		m.pasteLink("https://maskin.io")
		#expect(m.setLinkAddress("example.com"))
		#expect(m.text == "click [here](https://example.com) now")
		#expect(!m.setLinkAddress("not an address"))
		#expect(m.text == "click [here](https://example.com) now")
	}

	@Test func removingTheLinkKeepsTheWordsAndClosesTheBar() {
		let m = model("click here now", selection: 6..<10)
		m.pasteLink("https://maskin.io")
		m.removeLinkUnderSelection()
		#expect(m.text == "click here now")
		#expect(!m.linkBarOpen)
	}

	@Test func aPasteOverALinkedSelectionGivesItTheNewAddress() {
		let m = model("a [b](https://old.com) c", selection: 3..<4)
		#expect(m.pasteLink("https://new.com"))
		#expect(m.text == "a [b](https://new.com) c")
	}
}

@Suite("Link cards and chips in a sent message") struct LinkCardsTests {
	private typealias Part = LinkCards.Part

	@Test func anAddressOnItsOwnLineIsACard() {
		let parts = LinkCards.parts(of: "Look:\nhttps://example.com/a\nthanks")
		#expect(parts == [Part.text("Look:"), Part.card("https://example.com/a"), Part.text("thanks")])
	}

	@Test func anAddressInASentenceIsNotACard() {
		#expect(LinkCards.parts(of: "see https://example.com/a now") == nil)
	}

	@Test func wordsTheSenderLinkedStayWords() {
		#expect(LinkCards.parts(of: "[the report](https://example.com/a)") == nil)
		#expect(LinkCards.parts(of: "[https://example.com/a](https://example.com/a)") == [Part.card("https://example.com/a")])
	}

	@Test func maskinAndGitHubLinksKeepTheirOwnChips() {
		#expect(!LinkCards.isWebAddress("https://maskin.io/docs"))
		#expect(!LinkCards.isWebAddress("https://github.com/sindre-ai/maskin/pull/12"))
		#expect(LinkCards.isWebAddress("https://github.com/sindre-ai/maskin"))
		#expect(!LinkCards.isWebAddress("mailto:sam@maskin.io"))
		#expect(LinkCards.parts(of: "https://github.com/sindre-ai/maskin/issues/3") == nil)
	}

	@Test func atMostThreeCardsThenTheRestIsText() {
		let text = (1...4).map { "https://example.com/\($0)" }.joined(separator: "\n")
		let parts = LinkCards.parts(of: text)
		#expect(
			parts == [
				Part.card("https://example.com/1"), Part.card("https://example.com/2"), Part.card("https://example.com/3"),
				Part.text("https://example.com/4"),
			])
	}

	@Test func codeIsNeverACard() {
		#expect(LinkCards.parts(of: "```\nhttps://example.com/a\n```") == nil)
	}

	@Test func aBareAddressInASentenceBecomesALinkToItself() {
		#expect(
			LinkCards.chipMarkdown("see https://example.com/a. ok")
				== "see [https://example.com/a](https://example.com/a). ok")
		#expect(LinkCards.chipMarkdown("[words](https://example.com/a)") == "[words](https://example.com/a)")
	}

	@Test func onlyTheAddressItselfIsAChipNotLinkedWords() {
		let text = "see https://example.com/a and [the doc](https://example.com/b)"
		#expect(LinkCards.chipAddresses(in: text) == ["https://example.com/a"])
	}

	@Test func theChipShowsTheAddressWithoutItsSchemeCutAtThirtyCharacters() {
		#expect(LinkCards.shortAddress("https://example.com/") == "example.com")
		let long = LinkCards.shortAddress("https://example.com/a/very/long/path/that/goes/on/and/on")
		#expect(long.count == LinkCards.chipLength)
		#expect(long.hasSuffix("\u{2026}"))
		#expect(LinkCards.domain(of: "https://www.example.com/x") == "example.com")
	}

	@Test func theCardIsLoadingForSixSecondsThenHasNoPreview() {
		let sent = Date(timeIntervalSince1970: 1_000)
		let address = "https://example.com/a"
		#expect(LinkCards.face(for: address, entries: [], sentAt: sent, now: sent.addingTimeInterval(2)) == .loading)
		#expect(LinkCards.face(for: address, entries: [], sentAt: sent, now: sent.addingTimeInterval(10)) == .noPreview)
		#expect(LinkCards.face(for: address, entries: [], sentAt: nil, now: sent) == .loading)
	}

	@Test func aSavedEntryDecidesWhatTheCardShows() {
		let address = "https://example.com/a"
		let now = Date(timeIntervalSince1970: 1_000)
		let ready = LinkPreview(url: address, status: .ready, title: "Hello")
		#expect(LinkCards.face(for: address, entries: [ready], sentAt: now, now: now) == .ready(ready))
		let empty = LinkPreview(url: address, status: .ready)
		#expect(LinkCards.face(for: address, entries: [empty], sentAt: now, now: now) == .noPreview)
		let none = LinkPreview(url: address, status: .none)
		#expect(LinkCards.face(for: address, entries: [none], sentAt: now, now: now) == .noPreview)
		let removed = LinkPreview(url: address, status: .removed)
		#expect(LinkCards.face(for: address, entries: [removed], sentAt: now, now: now) == nil)
	}

	@Test func anEntryMatchesWithOrWithoutATrailingSlash() {
		let entry = LinkPreview(url: "https://example.com/", status: .ready, title: "Home")
		#expect(LinkCards.savedEntry(for: "https://example.com", in: [entry]) == entry)
	}

	@Test func entriesAreReadFromTheMessageMetadata() {
		let metadata = JSONValue.object([
			"link_previews": .array([
				.object([
					"url": .string("https://example.com/a"), "status": .string("ready"), "title": .string("Hello"),
					"description": .string("  "), "image_url": .string("/img.png"),
				]),
				.object(["status": .string("ready")]),
				.object(["url": .string("https://example.com/b"), "status": .string("unknown")]),
			])
		])
		let entries = LinkPreview.entries(in: metadata)
		#expect(entries.count == 1)
		#expect(entries.first?.title == "Hello")
		#expect(entries.first?.summary == nil)
		#expect(entries.first?.imageURL == "/img.png")
		#expect(LinkPreview.entries(in: nil).isEmpty)
	}
}

@Suite("Link preview pictures and Remove preview") struct LinkPreviewWireTests {
	private let base = URL(string: "https://app.test")!

	@Test func aSavedPathIsReadAgainstTheAppAddress() {
		let url = LinkCards.assetURL("/api/link-previews/3f2a", base: base)
		#expect(url?.absoluteString == "https://app.test/api/link-previews/3f2a")
	}

	@Test func theSavedIconPathIsReadAgainstTheAppAddress() {
		let metadata: JSONValue = .object([
			"link_previews": .array([
				.object([
					"url": .string("https://example.com/a"), "status": .string("ready"),
					"icon_url": .string("/api/link-previews/9c1e"),
				]),
				.object(["url": .string("https://example.com/b"), "status": .string("ready"), "icon_url": .string("  ")]),
				.object(["url": .string("https://example.com/c"), "status": .string("ready")]),
			])
		])
		let entries = LinkPreview.entries(in: metadata)
		let icons = entries.map { $0.iconURL.flatMap { LinkCards.assetURL($0, base: base) }?.absoluteString }
		#expect(icons == ["https://app.test/api/link-previews/9c1e", nil, nil])
	}

	@Test func aFullAddressIsKept() {
		#expect(LinkCards.assetURL("https://cdn.test/a.png", base: base)?.absoluteString == "https://cdn.test/a.png")
		#expect(LinkCards.assetURL("https://cdn.test/a.png", base: nil)?.absoluteString == "https://cdn.test/a.png")
	}

	@Test func aPathWithoutTheAppAddressOrAnotherKindOfAddressLoadsNothing() {
		#expect(LinkCards.assetURL("/api/link-previews/3f2a", base: nil) == nil)
		#expect(LinkCards.assetURL("//evil.test/a.png", base: base) == nil)
		#expect(LinkCards.assetURL("javascript:alert(1)", base: base) == nil)
		#expect(LinkCards.assetURL("data:image/png;base64,AAAA", base: base) == nil)
	}

	@Test func removeIsAPatchOfTheMessagesPreviewsWithTheAddressAndStatus() async throws {
		let previews = APILinkPreviews(
			baseURL: base, clientSource: "iphone", credentials: { MaskinCredentials(apiKey: "k", workspaceId: "w") })
		let body = try JSONEncoder().encode(["url": "https://example.com/a", "status": "removed"])
		let url = base.appendingPathComponent("api/conversations/c1/messages/42/link-previews")
		let request = await previews.makeRequest(url: url, method: "PATCH", body: body)
		#expect(request.httpMethod == "PATCH")
		#expect(request.url?.absoluteString == "https://app.test/api/conversations/c1/messages/42/link-previews")
		#expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer k")
		#expect(request.value(forHTTPHeaderField: "X-Workspace-Id") == "w")
		#expect(request.value(forHTTPHeaderField: "Idempotency-Key") != nil)
		let sent = try JSONDecoder().decode([String: String].self, from: request.httpBody ?? Data())
		#expect(sent == ["url": "https://example.com/a", "status": "removed"])
	}
}
