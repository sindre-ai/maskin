import Testing

@testable import MaskinCore

@MainActor
@Suite("CardExpansion")
struct CardExpansionTests {
	@Test func cardsStartCompact() {
		#expect(CardExpansion().isExpanded("a") == false)
	}

	@Test func askExpandsOnlyThatCard() {
		let expansion = CardExpansion()
		expansion.expand("a")
		#expect(expansion.isExpanded("a"))
		#expect(expansion.isExpanded("b") == false)
	}

	@Test func showLessCollapsesAgain() {
		let expansion = CardExpansion()
		expansion.expand("a")
		expansion.collapse("a")
		#expect(expansion.isExpanded("a") == false)
	}

	@Test(arguments: [
		CardExpansion.Engagement(composerFocused: true),
		.init(threadOpen: true),
	])
	func engagementOpensACompactCard(_ engagement: CardExpansion.Engagement) {
		let expansion = CardExpansion()
		#expect(expansion.isExpanded("a", engagement: engagement))
		#expect(expansion.isManuallyExpanded("a") == false)
	}

	@Test func engagedCardCannotBeCollapsed() {
		let expansion = CardExpansion()
		expansion.expand("a")
		let engaged = CardExpansion.Engagement(composerFocused: true)
		#expect(expansion.canCollapse("a", engagement: engaged) == false)
		expansion.collapse("a")
		#expect(expansion.isExpanded("a", engagement: engaged))
		#expect(expansion.isExpanded("a") == false)
	}

	@Test func typedTextDoesNotHoldACardOpen() {
		// Show less folds the card and keeps the text; the folded card shows a Draft tag.
		let expansion = CardExpansion()
		expansion.expand("a")
		let typed = CardExpansion.Engagement(hasDraft: true)
		#expect(typed.isEngaged == false)
		#expect(expansion.canCollapse("a", engagement: typed))
		expansion.collapse("a")
		#expect(expansion.isExpanded("a", engagement: typed) == false)
	}

	@Test func theTopCardStartsOpenAndTheRestFolded() {
		let expansion = CardExpansion()
		expansion.openTopOnce("a")
		#expect(expansion.isExpanded("a"))
		#expect(expansion.isExpanded("b") == false)
	}

	@Test func openingAnotherCardFoldsNothing() {
		let expansion = CardExpansion()
		expansion.openTopOnce("a")
		expansion.expand("b")
		#expect(expansion.isExpanded("a"))
		#expect(expansion.isExpanded("b"))
	}

	@Test func theTopCardCanBeFoldedAndOpenedAgain() {
		let expansion = CardExpansion()
		expansion.openTopOnce("a")
		expansion.expand("a")  // already open: stays open
		#expect(expansion.isExpanded("a"))
		expansion.collapse("a")
		#expect(expansion.isExpanded("a") == false)
		expansion.expand("a")
		#expect(expansion.isExpanded("a"))
	}

	@Test func onlyTheFirstTopCardCounts() {
		let expansion = CardExpansion()
		expansion.openTopOnce(nil)  // nothing loaded yet: does not use up the choice
		expansion.openTopOnce("a")
		expansion.openTopOnce("z")  // a new ask arrives above it later
		#expect(expansion.isExpanded("a"))
		#expect(expansion.isExpanded("z") == false)
	}

	@Test func pruneDropsCardsThatLeftTheFeed() {
		let expansion = CardExpansion()
		expansion.expand("a")
		expansion.expand("b")
		expansion.prune(keeping: ["b"])
		#expect(expansion.isManuallyExpanded("a") == false)
		#expect(expansion.isManuallyExpanded("b"))
	}

	@Test func theExpandedSettingStartsEveryRowOpenAndAFoldSticksPerCard() {
		let expansion = CardExpansion()
		expansion.setStartsOpen(true)
		#expect(expansion.isManuallyExpanded("a"))
		expansion.collapse("a")
		#expect(expansion.isManuallyExpanded("a") == false)
		#expect(expansion.isManuallyExpanded("b"))
		expansion.expand("a")
		#expect(expansion.isManuallyExpanded("a"))
	}

	@Test func changingTheSettingDropsTheReadersPerCardChoices() {
		let expansion = CardExpansion()
		expansion.expand("a")
		expansion.setStartsOpen(true)
		expansion.collapse("b")
		expansion.setStartsOpen(false)
		#expect(expansion.isManuallyExpanded("a") == false)
		#expect(expansion.isManuallyExpanded("b") == false)
	}

	@Test func pruneForgetsFoldedCardsToo() {
		let expansion = CardExpansion()
		expansion.setStartsOpen(true)
		expansion.collapse("a")
		expansion.prune(keeping: ["b"])
		#expect(expansion.isManuallyExpanded("a"))
	}
}

@Suite("ObjectLinks")
struct ObjectLinksTests {
	@Test func findsEveryOccurrenceIgnoringCase() {
		let text = "Ship the Launch plan. The launch plan needs you."
		let ranges = ObjectLinks.ranges(of: "launch plan", in: text)
		#expect(ranges.map { String(text[$0]) } == ["Launch plan", "launch plan"])
	}

	@Test func blankOrMissingNameFindsNothing() {
		#expect(ObjectLinks.ranges(of: nil, in: "text").isEmpty)
		#expect(ObjectLinks.ranges(of: "  ", in: "text").isEmpty)
		#expect(ObjectLinks.ranges(of: "absent", in: "text").isEmpty)
	}
}
