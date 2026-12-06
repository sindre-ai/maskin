import Foundation
import Testing

@testable import MaskinCore

@Suite("DeepLink Why page")
struct DeepLinkWhyTests {
	let ws = "7d1f0c52-0e0a-4f43-9c1e-aaaaaaaaaaaa"
	let id = "11111111-2222-3333-4444-555555555555"

	@Test("a Why link names one item, and the bare route is the list")
	func parses() {
		#expect(DeepLink(string: "maskin://\(ws)/why/\(id)") == .why(workspaceId: ws, entityId: id))
		#expect(DeepLink(string: "https://maskin.io/\(ws)/why/\(id)") == .why(workspaceId: ws, entityId: id))
		#expect(DeepLink(string: "maskin://\(ws)/why") == .why(workspaceId: ws, entityId: nil))
		#expect(DeepLink(string: "https://maskin.io/\(ws)/why") == .why(workspaceId: ws, entityId: nil))
	}

	@Test("anything longer or odd is not a Why link")
	func rejects() {
		#expect(DeepLink(string: "maskin://\(ws)/why/\(id)/more") == nil)
		#expect(DeepLink(string: "maskin://\(ws)/why/..") == nil)
	}

	@Test("the canonical and universal forms round trip")
	func roundTrips() {
		let item = DeepLink.why(workspaceId: ws, entityId: id)
		#expect(DeepLink(url: item.url) == item)
		#expect(DeepLink(url: item.universalURL()) == item)
		let list = DeepLink.why(workspaceId: ws, entityId: nil)
		#expect(DeepLink(url: list.url) == list)
		#expect(DeepLink(url: list.universalURL()) == list)
	}
}
