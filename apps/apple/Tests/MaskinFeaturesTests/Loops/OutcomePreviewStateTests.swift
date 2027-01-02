import Testing

@testable import MaskinFeatures

@Suite("Flow output preview state")
struct OutcomePreviewStateTests {
	@Test("a file that loaded with text renders it")
	func readyWhenTextLoaded() {
		#expect(OutcomePreviewState.resolve(fetchedText: "<p>Hi</p>", fetchFailed: false) == .ready(html: "<p>Hi</p>"))
	}

	@Test("a failed load, or a file with no text, shows the unavailable line instead of a blank box")
	func unavailableWhenNoText() {
		#expect(OutcomePreviewState.resolve(fetchedText: nil, fetchFailed: true) == .unavailable)
	}

	@Test("while the fetch is in flight the card keeps its placeholder")
	func loadingBeforeFetchEnds() {
		#expect(OutcomePreviewState.resolve(fetchedText: nil, fetchFailed: false) == .loading)
	}

	@Test("the copy is the spec's")
	func copy() {
		#expect(OutcomePreviewState.unavailableLine == "Preview not available")
		#expect(OutcomePreviewState.openLabel == "Open")
	}

	@Test("a preview gives up on loading after ten seconds")
	func timeout() {
		#expect(OutcomePreviewState.loadingTimeout == 10)
	}
}
