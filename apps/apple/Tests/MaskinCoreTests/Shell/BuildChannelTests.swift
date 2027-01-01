import Testing

@testable import MaskinCore

@Suite("BuildChannel")
struct BuildChannelTests {
	@Test("a debug build shows the developer switches")
	func debug() {
		#expect(BuildChannel.allowsDeveloperSwitches(isDebug: true, receiptName: nil))
		#expect(BuildChannel.allowsDeveloperSwitches(isDebug: true, receiptName: "receipt"))
	}

	@Test("a TestFlight build, whose receipt is sandboxReceipt, shows them")
	func testFlight() {
		#expect(BuildChannel.allowsDeveloperSwitches(isDebug: false, receiptName: "sandboxReceipt"))
	}

	@Test("an App Store build, or one with no receipt, hides them")
	func appStore() {
		#expect(!BuildChannel.allowsDeveloperSwitches(isDebug: false, receiptName: "receipt"))
		#expect(!BuildChannel.allowsDeveloperSwitches(isDebug: false, receiptName: nil))
	}
}
