import Foundation
import Testing

@testable import MaskinCore

@Suite("Watch areas")
struct WatchAreaTests {
	@Test("there are four areas, in Crown order, and the app opens on Chats")
	func areas() {
		#expect(WatchArea.allCases == [.forYou, .chats, .flows, .briefing])
		#expect(WatchArea.opening == .chats)
	}

	@Test("a complication, Smart Stack card or decision alert opens For You directly")
	func needsYou() {
		#expect(WatchArea.link(for: URL(string: "maskin-watch://needs-you")!) == WatchArea.Link(area: .forYou))
	}

	@Test("ask opens Chats, brief plays in Briefing and a flow opens in Flows")
	func others() {
		#expect(WatchArea.link(for: URL(string: "maskin-watch://ask")!) == WatchArea.Link(area: .chats))
		#expect(
			WatchArea.link(for: URL(string: "maskin-watch://brief")!)
				== WatchArea.Link(area: .briefing, playsBriefing: true))
		#expect(
			WatchArea.link(for: URL(string: "maskin-watch://flow/abc")!)
				== WatchArea.Link(area: .flows, flowID: "abc"))
	}

	@Test("another scheme or host is not ours")
	func unknown() {
		#expect(WatchArea.link(for: URL(string: "https://maskin.io/ask")!) == nil)
		#expect(WatchArea.link(for: URL(string: "maskin-watch://settings")!) == nil)
	}
}
