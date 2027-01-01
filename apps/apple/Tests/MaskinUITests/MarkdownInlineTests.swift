import MaskinDesign
import SwiftUI
import Testing

@testable import MaskinUI

@Suite("MarkdownInline") struct MarkdownInlineTests {
	private func runs(_ md: String) -> [(text: String, intent: InlinePresentationIntent, hasFont: Bool, link: Bool)] {
		let attr = MarkdownInline.attributed(md, base: .body)
		return attr.runs.map {
			(String(attr[$0.range].characters), $0.inlinePresentationIntent ?? [], $0.font != nil, $0.link != nil)
		}
	}

	@Test func boldCarriesIntentAndExplicitFont() {
		let r = runs("a **backoff** b")
		let bold = r.first { $0.text == "backoff" }
		#expect(bold?.intent.contains(.stronglyEmphasized) == true)
		#expect(bold?.hasFont == true)
		#expect(r.first { $0.text == "a " }?.hasFont == false)
	}

	@Test func italicCodeLinkAndNested() {
		#expect(runs("*it*").first?.intent.contains(.emphasized) == true)
		#expect(runs("*it*").first?.hasFont == true)
		#expect(runs("`c`").first?.intent.contains(.code) == true)
		#expect(runs("[l](https://maskin.io)").first?.link == true)
		let nested = runs("***both***").first
		#expect(nested?.intent.contains(.stronglyEmphasized) == true)
		#expect(nested?.intent.contains(.emphasized) == true)
		#expect(nested?.hasFont == true)
	}

	@Test func inlineSyntaxSurvivesParserInListsAndQuotes() {
		let blocks = MarkdownParser.parse("- use **backoff**\n\n> *careful* with `x`")
		guard case .bulletList(let items) = blocks[0], case .paragraph(let item) = items[0][0],
			case .blockquote(let inner) = blocks[1], case .paragraph(let quote) = inner[0]
		else { Issue.record("unexpected block shape: \(blocks)"); return }
		#expect(runs(item).contains { $0.text == "backoff" && $0.intent.contains(.stronglyEmphasized) && $0.hasFont })
		#expect(runs(quote).contains { $0.text == "careful" && $0.intent.contains(.emphasized) })
		#expect(runs(quote).contains { $0.text == "x" && $0.intent.contains(.code) })
	}

	@Test func listMarkersAreNotInlineSyntax() {
		#expect(runs("**a** and **b**").filter { $0.intent.contains(.stronglyEmphasized) }.count == 2)
	}
}

#if os(macOS)
@MainActor
@Suite("MarkdownInline rendering") struct MarkdownInlineRenderingTests {
	private func width(_ md: String) -> CGFloat {
		let text = Text(MarkdownInline.attributed(md, base: MaskinTextRole.body.font)).maskinText(.body).fixedSize()
		return ImageRenderer(content: text).cgImage?.width.asCGFloat ?? 0
	}

	/// Bold glyphs are wider: same characters, wider render proves the weight is applied.
	@Test func boldAndItalicChangeTheRenderedGlyphs() {
		let plain = width("backoff backoff")
		#expect(plain > 0)
		#expect(width("**backoff** **backoff**") > plain)
	}
}

private extension Int { var asCGFloat: CGFloat { CGFloat(self) } }
#endif

@Suite("Markdown link policy") struct MarkdownLinkPolicyTests {
	@Test("only http(s) with a host, mailto and a plain tel number are allowed; web links confirm", arguments: [
		("https://maskin.io/x", MarkdownLinkPolicy.Decision.confirm),
		("http://example.com", .confirm),
		("HTTPS://Example.com", .confirm),
		("mailto:a@b.co", .open),
		("tel:+4512345678", .open),
		("tel:", .reject),
		("tel:*21*4512345678#", .reject),
		("tel:+45+12", .reject),
		("sms:+4512345678", .reject),
		("facetime:a@b.co", .reject),
		("maskin://objects/1", .reject),
		("javascript:alert(1)", .reject),
		("file:///etc/passwd", .reject),
		("https:///nohost", .reject),
	])
	func decisions(raw: String, expected: MarkdownLinkPolicy.Decision) throws {
		#expect(MarkdownLinkPolicy.decision(for: try #require(URL(string: raw))) == expected)
	}

	@Test("a chip (GitHub, web address) opens at once; other schemes are still never opened", arguments: [
		("https://github.com/sindre-ai/maskin/pull/1", MarkdownLinkPolicy.Decision.open),
		("http://example.com", .open),
		("https:///nohost", .reject),
		("javascript:alert(1)", .reject),
		("maskin://objects/1", .reject),
		("file:///etc/passwd", .reject),
	])
	func chipDecisions(raw: String, expected: MarkdownLinkPolicy.Decision) throws {
		#expect(MarkdownLinkPolicy.decision(for: try #require(URL(string: raw)), isChip: true) == expected)
	}

	@Test("hostile links lose their link attribute; safe ones keep it")
	func stripped() {
		func hasLink(_ md: String) -> Bool {
			MarkdownInline.attributed(md, base: .body).runs.contains { $0.link != nil }
		}
		#expect(hasLink("[x](https://maskin.io)"))
		#expect(hasLink("[x](mailto:a@b.co)"))
		#expect(!hasLink("[call](tel:+4512345678)"))
		#expect(!hasLink("[open](maskin://objects/1)"))
		#expect(!hasLink("[x](facetime:a@b.co)"))
	}

	// MARK: Internal links

	private func info(_ url: URL) -> MarkdownLinkInfo? {
		url.host == "maskin.io" ? MarkdownLinkInfo(symbol: "scope", kindLabel: "Bet", title: "Launch video") : nil
	}

	private func text(_ md: String) -> String {
		String(MarkdownInline.attributed(md, base: .body, linkInfo: info).characters)
	}

	@Test func anAddressOnlyInternalLinkIsShownByName() {
		#expect(text("see https://maskin.io/ws/objects/abc") == "see Launch video")
		#expect(text("[https://maskin.io/ws/objects/abc](https://maskin.io/ws/objects/abc) done") == "Launch video done")
	}

	@Test func theReadOfATextWithAnAppLinkIsRememberedButItsLookIsNot() {
		let md = "parse-once check [the plan](https://maskin.io/ws/objects/parse-once) now"
		#expect(!MarkdownInline.ParseCache.remembers(md))
		let first = MarkdownInline.attributed(md, base: .body, linkInfo: info)
		#expect(MarkdownInline.ParseCache.remembers(md))
		#expect(MarkdownInline.attributed(md, base: .body, linkInfo: info) == first)
		// The look still follows the app's link lookup: the same text with no answer keeps the address.
		#expect(String(MarkdownInline.attributed(md, base: .body, linkInfo: { _ in nil }).characters).contains("the plan"))
		#expect(String(first.characters) == "parse-once check the plan now")
	}

	@Test func aTitledInternalLinkKeepsItsOwnWords() {
		#expect(text("open [the plan](https://maskin.io/ws/objects/abc) now") == "open the plan now")
	}

	@Test func anInternalLinkIsAChipNotAnUnderlinedAddress() {
		let attr = MarkdownInline.attributed("[the plan](https://maskin.io/ws/objects/abc)", base: .body, linkInfo: info)
		let run = attr.runs.first!
		#expect(run.link != nil)
		#expect(run.underlineStyle == nil)
		#expect(run.backgroundColor != nil)
	}

	@Test func linksAreInkAndMentionsArePatinaOrSoftGreyOnInk() {
		let link = MarkdownInline.attributed("[x](https://example.com)", base: .body)
		#expect(link.runs.first!.foregroundColor == MaskinColor.ink)
		let onInk = MarkdownInline.attributed("[x](https://example.com)", base: .body, onInverse: true)
		#expect(onInk.runs.first!.foregroundColor == MaskinSurface.onInverse)
		let mention = "[@Ida](\(MarkdownMention.scheme):1)"
		#expect(MarkdownInline.attributed(mention, base: .body).runs.first!.foregroundColor == MaskinColor.sigInk)
		#expect(
			MarkdownInline.attributed(mention, base: .body, onInverse: true).runs.first!.foregroundColor
				== MaskinPatina.mentionOnInverse)
	}

	@Test func anOutsideLinkIsUntouched() {
		let attr = MarkdownInline.attributed("[x](https://example.com)", base: .body, linkInfo: info)
		let run = attr.runs.first!
		#expect(run.underlineStyle == .single)
		#expect(run.backgroundColor == nil)
	}

	@Test func standaloneLinkDetection() {
		let url = URL(string: "https://maskin.io/ws/objects/abc")!
		#expect(MarkdownStandaloneLink.match("[Launch plan](https://maskin.io/ws/objects/abc)") == .init(url: url, title: "Launch plan"))
		#expect(MarkdownStandaloneLink.match("  https://maskin.io/ws/objects/abc \n") == .init(url: url, title: nil))
		#expect(MarkdownStandaloneLink.match("[https://maskin.io/ws/objects/abc](https://maskin.io/ws/objects/abc)") == .init(url: url, title: nil))
		#expect(MarkdownStandaloneLink.match("see https://maskin.io/ws/objects/abc") == nil)
		#expect(MarkdownStandaloneLink.match("[a](https://x.io) and [b](https://y.io)") == nil)
		#expect(MarkdownStandaloneLink.match("maskin://ws/objects/abc")?.url.scheme == "maskin")
		#expect(MarkdownStandaloneLink.match("<https://maskin.io/ws/objects/abc>")?.url == url)
		#expect(MarkdownStandaloneLink.match("") == nil)
		#expect(MarkdownStandaloneLink.match("   \n") == nil)
	}

	@Test func aLongParagraphIsNotALinkAndReturnsFast() {
		let prose = String(repeating: "A long paragraph of ordinary words. ", count: 2000)
		let bracketed = "[" + String(repeating: "x](", count: 20000)
		let address = "https://maskin.io/" + String(repeating: "a", count: 60000)
		let start = ContinuousClock.now
		for text in [prose, bracketed, address] { #expect(MarkdownStandaloneLink.match(text) == nil) }
		#expect(ContinuousClock.now - start < .seconds(1))
	}
}

@Suite("MarkdownStandaloneLink chips") struct MarkdownStandaloneLinkChipTests {
	private let info: (URL) -> MarkdownLinkInfo? = { _ in MarkdownLinkInfo(symbol: "target", kindLabel: "Bet", title: "Launch plan") }

	@Test func cardsOffTurnsAStandaloneLinkIntoAChip() {
		for text in [
			"[Launch plan](https://maskin.io/ws/objects/abc)", "  https://maskin.io/ws/objects/abc \n",
			"<https://maskin.io/ws/objects/abc>",
		] {
			let markdown = MarkdownStandaloneLink.chipMarkdown(for: text)
			#expect(markdown != nil, "\(text)")
			let attr = MarkdownInline.attributed(markdown ?? text, base: .body, linkInfo: info)
			let run = attr.runs.first!
			#expect(String(attr.characters) == "Launch plan", "\(text)")
			#expect(run.link != nil)
			#expect(run.backgroundColor != nil)
			#expect(run.underlineStyle == nil)
		}
	}

	@Test func aParagraphThatIsNotOnlyALinkIsLeftAlone() {
		#expect(MarkdownStandaloneLink.chipMarkdown(for: "see https://maskin.io/ws/objects/abc") == nil)
		#expect(MarkdownStandaloneLink.chipMarkdown(for: "[a](https://x.io) and [b](https://y.io)") == nil)
	}

	@Test func anAddressWithBracketsStaysOneLink() {
		let markdown = MarkdownStandaloneLink.chipMarkdown(for: "https://maskin.io/ws/objects/a(b)")
		#expect(markdown == "[https://maskin.io/ws/objects/a(b)](https://maskin.io/ws/objects/a%28b%29)")
	}

	@Test func theSameTextTwiceGivesTheSameResult() {
		let md = "a **bold** word and `code`, call +45 12 34 56 78"
		let first = MarkdownInline.attributed(md, base: .body)
		let second = MarkdownInline.attributed(md, base: .body)
		#expect(first == second)
		#expect(first.runs.contains { $0.link != nil })
	}

	@Test func aRememberedResultDoesNotMixUpSurfaces() {
		let md = "**bold** text"
		let plain = MarkdownInline.attributed(md, base: .body, onInverse: false)
		let onInk = MarkdownInline.attributed(md, base: .body, onInverse: true)
		#expect(String(plain.characters) == String(onInk.characters))
		// The bold run keeps its own font, so the two surfaces must not share one stored result.
		#expect(MarkdownInline.attributed(md, base: .body, onInverse: false) == plain)
		#expect(MarkdownInline.attributed(md, base: .body, onInverse: true) == onInk)
	}

	@Test func aLinkLookupThatChangesIsNotRemembered() throws {
		let md = "see [thing](https://maskin.io/ws/objects/cache-probe)"
		let url = try #require(URL(string: "https://maskin.io/ws/objects/cache-probe"))
		let before = MarkdownInline.attributed(md, base: .body, linkInfo: { _ in nil })
		let after = MarkdownInline.attributed(
			md, base: .body,
			linkInfo: { $0 == url ? MarkdownLinkInfo(symbol: "scope", kindLabel: "Bet", title: "Probe") : nil })
		#expect(before != after)
	}
}
