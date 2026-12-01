import Testing

@testable import MaskinFeatures

@Suite("IntroToolsView")
struct IntroToolsViewTests {
	@Test("three tools or fewer hide nothing")
	func nothingHidden() {
		#expect(IntroToolsView.moreLine(missing: 0) == nil)
		#expect(IntroToolsView.moreLine(missing: 3) == nil)
	}

	@Test("a fourth tool is counted, not dropped")
	func fourthTool() {
		#expect(IntroToolsView.moreLine(missing: 4) == "1 more tool needs setup")
		#expect(IntroToolsView.moreLine(missing: 6) == "3 more tools need setup")
	}
}
