import MaskinDesign
import SwiftUI
import Testing

@testable import MaskinUI

@Suite("Markdown chip name and dots") struct MarkdownChipTests {
	// MARK: Name

	@Test func aShortTitleIsShownWhole() {
		#expect(MarkdownChip.shortName("Launch video") == "Launch video")
		#expect(MarkdownChip.shortName("  Launch video \n") == "Launch video")
	}

	@Test func onlyTheTextBeforeALongDashShows() {
		#expect(MarkdownChip.shortName("David Harboe \u{2014} Norlix (CTO & Co-founder)") == "David Harboe")
		// A short dash or a dash with no spaces around it is part of the name.
		#expect(MarkdownChip.shortName("Q3 - plan") == "Q3 - plan")
		#expect(MarkdownChip.shortName("Q3\u{2014}plan") == "Q3\u{2014}plan")
	}

	@Test func aTitleThatStartsWithTheDashKeepsItsWords() {
		#expect(MarkdownChip.shortName(" \u{2014} later") == "\u{2014} later")
	}

	@Test func aTitleOf90CharactersIsNotCut() {
		let title = String(repeating: "a", count: 90)
		#expect(MarkdownChip.shortName(title) == title)
	}

	@Test func aLongTitleIsCutAtTheLastSpaceBefore90WhenThatIsPast60() {
		let words = (0..<30).map { _ in "abcd" }.joined(separator: " ")  // 149 characters, a space every 5
		let name = MarkdownChip.shortName(words)
		#expect(name.hasSuffix("\u{2026}"))
		#expect(name.count <= 91)
		#expect(name.count > 60)
		#expect(!name.dropLast().hasSuffix(" "))
		// It lands on a word end, not in the middle of one.
		#expect(name.dropLast().hasSuffix("abcd"))
	}

	@Test func aLongTitleWithNoSpacePast60IsCutAt90() {
		let title = "short words " + String(repeating: "x", count: 120)
		let name = MarkdownChip.shortName(title)
		#expect(name == String(title.prefix(90)) + "\u{2026}")
	}

	@Test func theDashRuleRunsBeforeTheLengthRule() {
		let title = "Short \u{2014} " + String(repeating: "word ", count: 40)
		#expect(MarkdownChip.shortName(title) == "Short")
	}

	// MARK: Status ring

	@Test(
		"the ring follows the stage",
		arguments: [
			("in_progress", StatusStage.progress), ("active", .progress), ("live", .review),
			("in_review", .review), ("blocked", .blocked), ("done", .done), ("completed", .done),
			("failed", .cancelled), ("at_risk", .blocked), ("todo", .todo), ("backlog", .todo),
			("parked", .blocked), ("some_custom_status", .unknown),
		])
	func ringStage(status: String, expected: StatusStage) {
		#expect(MarkdownChip.statusStage(for: status) == expected)
	}

	@Test func theFourGitHubStatesDrawFourDifferentRings() {
		// The workspace statuses GitHubPreview.statusKey gives Open, Draft, Merged and Closed. Told apart by shape, not colour.
		let keys = ["in_progress", "todo", "done", "cancelled"]
		let stages = keys.compactMap { MarkdownChip.statusStage(for: $0) }
		#expect(stages == [.progress, .todo, .done, .cancelled])
		#expect(Set(stages.map(\.chipGlyph)).count == 4)
		// Plain ink or muted ink, never a status tone, so no state is carried by colour alone.
		#expect(stages.allSatisfy { $0.color == MaskinColor.ink || $0.color == MaskinColor.ink4 })
	}

	@Test func noStatusMeansNoRing() {
		#expect(MarkdownChip.statusStage(for: nil) == nil)
		#expect(MarkdownChip.statusStage(for: "") == nil)
		#expect(MarkdownChip.statusStage(for: "  ") == nil)
	}

	@Test func theTypeDotKeepsItsHueForThreeTypesAndIsGreyForTheRest() {
		for type in ["insight", "bet", "doc"] {
			#expect(MaskinObjectType.dotColor(for: type) != MaskinColor.ink5)
		}
		// The web palette has one grey text colour, and the web task badge uses it, so a task dot is
		// grey like the types without a hue.
		for type in ["task", "person", "company", "meeting", "custom_thing"] {
			#expect(MaskinObjectType.dotColor(for: type) == MaskinColor.ink5)
		}
	}

	@Test(
		"the six types the web tints have a pair; the rest keep the neutral tile",
		arguments: ["insight", "bet", "task", "file", "conversation", "session"])
	func typesWithAPair(type: String) {
		#expect(MaskinObjectType.typePair(for: type) != nil)
		#expect(MaskinObjectType.chipGlyphColor(for: type) == MaskinTypePalette.all[type]?.fg)
	}

	@Test(
		"a type with no pair has no tile colour and a muted glyph",
		arguments: ["knowledge", "doc", "person", "company", "agent", "loop", "custom_thing"])
	func typesWithoutAPair(type: String) {
		#expect(MaskinObjectType.typePair(for: type) == nil)
		#expect(MaskinObjectType.chipGlyphColor(for: type) == MaskinColor.ink5)
	}

	@Test func betUsesTheTargetSymbolAndChatTheBubble() {
		#expect(MaskinObjectType.glyph(for: "bet") == "target")
		#expect(MaskinObjectType.glyph(for: "conversation") == "bubble.left")
		// The rest are as they were.
		#expect(MaskinObjectType.glyph(for: "insight") == "lightbulb")
		#expect(MaskinObjectType.glyph(for: "task") == "checkmark.square")
		#expect(MaskinObjectType.glyph(for: "session") == "shippingbox")
	}

	@Test func eachTypeWithItsOwnSymbolHasItsOwnChipGlyphAndAnUnknownTypeKeepsTheDot() {
		let types = ["insight", "bet", "task", "file", "conversation", "session"]
		#expect(Set(types.map(MaskinObjectType.chipGlyph(for:))).count == types.count)
		#expect(MaskinObjectType.chipGlyph(for: "custom_thing") == "\u{25CF}")
		#expect(MaskinObjectType.chipGlyph(for: "doc") == MaskinObjectType.chipGlyph(for: "file"))
	}
}

@Suite("MarkdownInline object chips") struct MarkdownInlineChipTests {
	private let url = "https://maskin.io/ws/objects/abc"

	private func render(_ md: String, info: MarkdownLinkInfo, onInverse: Bool = false) -> AttributedString {
		MarkdownInline.attributed(md, base: .body, linkInfo: { _ in info }, onInverse: onInverse)
	}

	private func text(_ attr: AttributedString) -> String { String(attr.characters) }

	private let task = MarkdownLinkInfo(
		symbol: "checkmark.square", kindLabel: "Task", title: "Fix login \u{2014} iOS only", objectType: "task",
		status: "in_progress")

	@Test func aLoadedObjectIsATypeGlyphTheShortNameAndAStatusRing() {
		let attr = render("see [the fix](\(url)) now", info: task)
		#expect(text(attr) == "see \(MaskinObjectType.chipGlyph(for: "task")) Fix login \u{25D1} now")
	}

	@Test func theWholeChipIsOneTappableLink() {
		let attr = render("[the fix](\(url))", info: task)
		let links = attr.runs.compactMap { $0.link }
		#expect(!links.isEmpty)
		#expect(links.allSatisfy { $0.absoluteString == url })
		#expect(attr.runs.allSatisfy { $0.link != nil && $0.underlineStyle == nil && $0.backgroundColor != nil })
	}

	@Test func theTypeGlyphWearsTheTypeColourAndTheRingIsInkNotAStatusTone() {
		let attr = render("[x](\(url))", info: task)
		let glyph = MaskinObjectType.chipGlyph(for: "task")
		let glyphs = attr.runs.filter { String(attr[$0.range].characters) == glyph }
		#expect(glyphs.count == 1)
		#expect(glyphs.first?.foregroundColor == MaskinTypePalette.all["task"]?.fg)
		let ring = attr.runs.first { String(attr[$0.range].characters) == "\u{25D1}" }
		#expect(ring?.foregroundColor == StatusStage.progress.color)
		#expect(ring?.foregroundColor != MaskinStatus.patina.fg)
	}

	@Test func aBlockedObjectsRingIsTheWarningColourAndADoneOneIsSolid() {
		var info = task
		info.status = "blocked"
		let blocked = render("[x](\(url))", info: info)
		let pause = blocked.runs.first { String(blocked[$0.range].characters) == "\u{2016}" }
		#expect(pause?.foregroundColor == MaskinColor.warning)
		info.status = "done"
		#expect(text(render("[x](\(url))", info: info)) == "\(MaskinObjectType.chipGlyph(for: "task")) Fix login \u{25CF}")
	}

	@Test func anObjectWithNoStatusHasNoStatusRing() {
		var info = task
		info.status = nil
		#expect(text(render("[x](\(url))", info: info)) == "\(MaskinObjectType.chipGlyph(for: "task")) Fix login")
	}

	@Test func inYourOwnBubbleTheGlyphAndTheRingAreOnInkAtSeventyPercent() {
		let attr = render("[x](\(url))", info: task, onInverse: true)
		let marks = attr.runs.filter {
			let mark = String(attr[$0.range].characters)
			return mark == MaskinObjectType.chipGlyph(for: "task") || mark == "\u{25D1}"
		}
		let expected = MaskinSurface.onInverse.opacity(0.7)
		#expect(marks.count == 2)
		#expect(marks.allSatisfy { $0.foregroundColor == expected })
	}

	@Test func whileLoadingItKeepsTheAuthorsWordsBehindAGreyDot() {
		let info = MarkdownLinkInfo(symbol: "doc.text", kindLabel: "Object", phase: .loading)
		let attr = render("[the plan](\(url))", info: info)
		#expect(text(attr) == "\u{25CF} the plan")
		#expect(attr.runs.first?.foregroundColor == MaskinColor.ink5)
		#expect(text(render("\(url)", info: info)) == "\u{25CF} Object")
	}

	@Test func aDeletedObjectIsMutedItalicTextWithNoLinkAndNoTint() {
		let info = MarkdownLinkInfo(symbol: "trash", kindLabel: "Object", phase: .deleted)
		let attr = render("[the plan](\(url))", info: info)
		#expect(text(attr) == "Deleted object")
		#expect(attr.runs.allSatisfy { $0.link == nil && $0.backgroundColor == nil })
		#expect(attr.runs.first?.foregroundColor == MaskinColor.ink4)
	}

	@Test func anObjectThatCannotBeReadNowKeepsTheTintedChipWithNoDots() {
		let info = MarkdownLinkInfo(symbol: "doc.text", kindLabel: "Object")
		#expect(text(render("[the plan](\(url))", info: info)) == "the plan")
		#expect(text(render("\(url)", info: info)) == "Object")
	}

	@Test func aChatOrAgentLinkIsNameOnlyWithNoDots() {
		let info = MarkdownLinkInfo(symbol: "bubble.left", kindLabel: "Chat")
		#expect(text(render("[standup](\(url))", info: info)) == "standup")
	}
}
