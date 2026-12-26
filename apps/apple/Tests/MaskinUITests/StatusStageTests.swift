import Testing

@testable import MaskinUI

/// The iPhone stage rule against the web one: every row of `statusStage` in
/// `apps/web/src/__tests__/lib/constants.test.ts`, so a change to one side fails here.
@Suite("Status stage") struct StatusStageTests {
	@Test(
		"matches the web statusStage",
		arguments: [
			("done", StatusStage.done), ("in_review", .review), ("live", .review), ("scored", .review),
			("succeeded", .done), ("In progress", .progress), ("active", .progress), ("define", .define),
			("Define", .define), ("opportunity", .todo), ("todo", .todo), ("backlog", .todo),
			("cancelled", .cancelled), ("canceled", .cancelled), ("discarded", .cancelled),
			("failed", .cancelled), ("blocked", .blocked), ("paused", .blocked), ("parked", .blocked),
			("at_risk", .blocked), ("pilot", .define), ("supervised", .progress), ("draft", .todo),
			("archived", .archived), ("new", .todo), ("at-risk", .blocked),
		])
	func webRows(status: String, expected: StatusStage) {
		#expect(StatusStage(status: status) == expected)
	}

	@Test func aCustomWorkspaceStatusIsUnknownNeverNotStarted() {
		#expect(StatusStage(status: "waiting_for_legal") == .unknown)
		#expect(StatusStage(status: "") == .unknown)
		#expect(StatusStage(status: "fully_autonomous") == .unknown)
		#expect(StatusStage(status: "learning") == .unknown)
	}

	@Test func everyStageHasItsOwnChipGlyph() {
		let glyphs = Set(StatusStage.allCases.map(\.chipGlyph))
		#expect(glyphs.count == StatusStage.allCases.count)
	}

	@Test func theBlockedStageIsTheOnlyOneInTheWarningColour() {
		#expect(StatusStage.allCases.filter { $0.color == StatusStage.blocked.color } == [.blocked])
	}

	@Test func theRingFillsAQuarterAHalfAndThreeQuarters() {
		#expect(StatusRing.fill(of: .define) == 0.25)
		#expect(StatusRing.fill(of: .progress) == 0.5)
		#expect(StatusRing.fill(of: .review) == 0.75)
		#expect(StatusRing.fill(of: .done) == nil)
		#expect(StatusRing.fill(of: .todo) == nil)
	}
}
