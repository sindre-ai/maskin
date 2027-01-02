import Testing

@testable import MaskinCore

@Suite("Plain text of a snippet")
struct SearchPlainTextTests {
	@Test("bold marks go and the words stay")
	func bold() {
		#expect(SearchHighlight.plain("**Cause:** the flag is off") == "Cause: the flag is off")
	}

	@Test("a link keeps its label")
	func link() {
		#expect(
			SearchHighlight.plain("[Gap: Native app lacks Flow custom views](https://maskin.io/x) and more")
				== "Gap: Native app lacks Flow custom views and more")
	}

	@Test("a link the server cut half way keeps its label")
	func cutLink() {
		#expect(
			SearchHighlight.plain("Gap: see [Native app lacks Flow custom views](https://maskin.io/ab\u{2026}")
				== "Gap: see Native app lacks Flow custom views")
	}

	@Test("quote, heading and list marks at the start of a line go")
	func lineMarks() {
		#expect(SearchHighlight.plain("> **In one line:** Search should") == "In one line: Search should")
		#expect(SearchHighlight.plain("# Title\n- one\n- two") == "Title one two")
	}

	@Test("plain words are left as they are")
	func plainStays() {
		#expect(SearchHighlight.plain("Developer, Me") == "Developer, Me")
		#expect(SearchHighlight.plain("   ") == "")
	}
}
