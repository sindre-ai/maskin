import Foundation
import Testing

@testable import MaskinFeatures

@Suite("ChatPositionHold")
struct ChatPositionHoldTests {
	private typealias Hold = ChatPositionHold

	private func row(width: CGFloat = 358, height: CGFloat, maxY: CGFloat) -> Hold.RowMetrics {
		Hold.RowMetrics(width: width, height: height, maxY: maxY)
	}

	// MARK: Reading a row's change

	@Test("a card replacing a chip above the screen is a request to shift by the extra height")
	func cardAboveTheScreen() throws {
		let request = try #require(Hold.request(before: row(height: 60, maxY: -120), after: row(height: 190, maxY: 10)))
		#expect(request == Hold.Request(heightChange: 130, endedAboveViewport: true))
	}

	@Test("a card arriving below the top edge is not above the screen")
	func cardInView() throws {
		let request = try #require(Hold.request(before: row(height: 60, maxY: 200), after: row(height: 190, maxY: 330)))
		#expect(request.endedAboveViewport == false)
	}

	@Test("a row whose bottom edge is exactly on the top edge counts as above")
	func edgeCountsAsAbove() throws {
		let request = try #require(Hold.request(before: row(height: 60, maxY: 0), after: row(height: 90, maxY: 30)))
		#expect(request.endedAboveViewport)
	}

	@Test("no change in height is no request, and rounding is ignored")
	func sameHeight() {
		#expect(Hold.request(before: row(height: 60, maxY: -5), after: row(height: 60, maxY: -9)) == nil)
		#expect(Hold.request(before: row(height: 60, maxY: -5), after: row(height: 60.3, maxY: -5)) == nil)
	}

	@Test("a width change as well (rotation, text size) is not this row's doing")
	func widthChanged() {
		#expect(Hold.request(before: row(width: 358, height: 60, maxY: -5), after: row(width: 700, height: 190, maxY: -5)) == nil)
	}

	@Test("a card that turns back into a chip shifts the other way")
	func shrink() throws {
		let request = try #require(Hold.request(before: row(height: 190, maxY: -40), after: row(height: 60, maxY: -170)))
		#expect(request.heightChange == -130)
	}

	// MARK: What the thread does

	@Test("above the screen and not pinned: shift by the height change")
	func shiftsWhenAbove() {
		let request = Hold.Request(heightChange: 130, endedAboveViewport: true)
		#expect(Hold.action(for: request, pinnedToBottom: false, opening: false) == .shift(130))
	}

	@Test("in or below the screen and not pinned: nothing moves")
	func staysWhenNotAbove() {
		let request = Hold.Request(heightChange: 130, endedAboveViewport: false)
		#expect(Hold.action(for: request, pinnedToBottom: false, opening: false) == .none)
	}

	@Test("a thread pinned to the bottom stays pinned, whichever row grew")
	func pinnedStaysPinned() {
		for above in [true, false] {
			let request = Hold.Request(heightChange: 130, endedAboveViewport: above)
			#expect(Hold.action(for: request, pinnedToBottom: true, opening: false) == .stayAtBottom)
		}
	}

	@Test("while the thread is choosing its opening position it is left alone")
	func openingIsLeftAlone() {
		let request = Hold.Request(heightChange: 130, endedAboveViewport: true)
		#expect(Hold.action(for: request, pinnedToBottom: true, opening: true) == .none)
		#expect(Hold.action(for: request, pinnedToBottom: false, opening: true) == .none)
	}

	// MARK: The holder

	@MainActor
	@Test("the holder carries out the action for its thread")
	func holderCarriesItOut() {
		let holder = ChatPositionHolder()
		var shifts: [CGFloat] = []
		var bottoms = 0
		holder.shift = { shifts.append($0) }
		holder.keepAtBottom = { bottoms += 1 }

		holder.rowChanged(.init(heightChange: 130, endedAboveViewport: true))
		#expect(shifts == [130])
		#expect(bottoms == 0)

		holder.rowChanged(.init(heightChange: 130, endedAboveViewport: false))
		#expect(shifts == [130])

		holder.isPinnedToBottom = { true }
		holder.rowChanged(.init(heightChange: 130, endedAboveViewport: true))
		#expect(shifts == [130])
		#expect(bottoms == 1)
	}
}
