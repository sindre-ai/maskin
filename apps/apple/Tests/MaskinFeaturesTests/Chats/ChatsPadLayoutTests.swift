import SwiftUI
import Testing

@testable import MaskinFeatures

@Suite("iPad Chats layout")
struct ChatsPadLayoutTests {
	@Test("a window taller than wide is portrait")
	func portrait() {
		#expect(ChatsPadLayout.isPortrait(CGSize(width: 744, height: 1133)))
		#expect(!ChatsPadLayout.isPortrait(CGSize(width: 1133, height: 744)))
		#expect(!ChatsPadLayout.isPortrait(CGSize(width: 800, height: 800)))
	}

	@Test("the list is 336 wide in portrait and 400 in landscape")
	func widths() {
		#expect(ChatsPadLayout.listWidth(portrait: true) == 336)
		#expect(ChatsPadLayout.listWidth(portrait: false) == 400)
	}

	@Test("at regular width the list always shows, with a chat open or not, in either shape")
	func regularVisibility() {
		for portrait in [true, false] {
			for hasSelection in [true, false] {
				#expect(
					ChatsPadLayout.visibility(portrait: portrait, hasSelection: hasSelection, regularWidth: true) == .all)
			}
		}
	}

	@Test("at regular width the panel button hides the list in either shape")
	func hiddenList() {
		for portrait in [true, false] {
			#expect(
				ChatsPadLayout.visibility(portrait: portrait, hasSelection: true, regularWidth: true, listHidden: true)
					== .detailOnly)
		}
	}

	@Test("a narrow window keeps today's behaviour: portrait hides the list once a chat is open")
	func narrowVisibility() {
		#expect(ChatsPadLayout.visibility(portrait: true, hasSelection: true, regularWidth: false) == .detailOnly)
		#expect(ChatsPadLayout.visibility(portrait: true, hasSelection: false, regularWidth: false) == .all)
		#expect(ChatsPadLayout.visibility(portrait: false, hasSelection: true, regularWidth: false) == .all)
	}
}
