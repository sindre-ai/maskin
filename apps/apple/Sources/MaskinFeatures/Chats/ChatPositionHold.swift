import SwiftUI

/// Holds the reader's place in a chat thread when a row grows above what they are looking at. The case that
/// matters: a GitHub link is drawn as a chip first and turns into a taller card when the server answers, which can
/// happen to a message that has already scrolled off the top (native spec N1.2, condition 3). The scroll view alone
/// would leave the offset where it was, so everything on screen would slide down by the card's extra height.
///
/// The decision is plain numbers so it is tested without a screen; `ChatPositionHolder` carries it out for one
/// thread, and `GitHubRowPositionHold` is the part a message row adds to report its own change.
enum ChatPositionHold {
	/// What one row's change looks like to the thread.
	struct Request: Equatable {
		/// New height minus old height of the row, in points. Positive when a card replaced a chip.
		var heightChange: CGFloat
		/// The row's bottom edge was at or above the top of the visible area before it changed.
		var endedAboveViewport: Bool
	}

	enum Action: Equatable {
		/// Nothing moves: the change is below or inside what the reader sees, or the thread is still opening.
		case none
		/// The thread is pinned to its newest message and stays there.
		case stayAtBottom
		/// Move the offset by this many points, so the messages on screen stay where they were.
		case shift(CGFloat)
	}

	/// A row's size and where its bottom edge sat, in the scroll view's own space (0 is the top of the visible area).
	struct RowMetrics: Equatable {
		var width: CGFloat
		var height: CGFloat
		var maxY: CGFloat

		static let zero = RowMetrics(width: 0, height: 0, maxY: 0)
	}

	/// A change smaller than this is rounding, not a card arriving.
	static let minimumChange: CGFloat = 0.5

	/// The change between two readings of one row, or nil when the row did not change height or changed width as
	/// well (a rotation or a text-size change moves the whole thread, which is not this row's doing).
	static func request(before: RowMetrics, after: RowMetrics) -> Request? {
		guard abs(after.width - before.width) < minimumChange else { return nil }
		let change = after.height - before.height
		guard abs(change) >= minimumChange else { return nil }
		return Request(heightChange: change, endedAboveViewport: before.maxY <= 0)
	}

	/// What the thread does about it.
	/// - `opening`: the thread is still choosing its opening position, which scrolls on its own.
	/// - `pinnedToBottom`: the reader is at the newest message.
	static func action(for request: Request, pinnedToBottom: Bool, opening: Bool) -> Action {
		guard !opening else { return .none }
		if pinnedToBottom { return .stayAtBottom }
		guard request.endedAboveViewport else { return .none }
		return .shift(request.heightChange)
	}
}

/// One per chat thread. The thread installs what it can do (where it is, how to scroll); message rows report to it
/// through the environment. A reference, so putting it in the environment never redraws the rows.
@MainActor
final class ChatPositionHolder {
	/// The scroll offset, kept current by the thread's scroll view. Not observed: it changes every frame.
	var offset: CGFloat = 0
	/// Moves the offset by a number of points (iOS 18 and later; earlier systems have no way to set an offset).
	var shift: (@MainActor (CGFloat) -> Void)?
	var keepAtBottom: (@MainActor () -> Void)?
	var isPinnedToBottom: @MainActor () -> Bool = { false }
	var isOpening: @MainActor () -> Bool = { false }

	func rowChanged(_ request: ChatPositionHold.Request) {
		switch ChatPositionHold.action(for: request, pinnedToBottom: isPinnedToBottom(), opening: isOpening()) {
		case .none: break
		case .stayAtBottom: keepAtBottom?()
		case .shift(let points): shift?(points)
		}
	}
}

extension EnvironmentValues {
	/// The thread's position holder; nil outside a thread (previews, tests, thread replies).
	@Entry var chatPositionHolder: ChatPositionHolder? = nil
}

// MARK: Message rows

/// Reports a row's height changes to the thread, for rows that may hold a GitHub card. Every other row reports a
/// constant, so nothing is recomputed for them as the thread scrolls.
struct GitHubRowPositionHold: ViewModifier {
	let active: Bool
	@Environment(\.chatPositionHolder) private var holder
	@State private var last = Last()

	/// The previous reading. A reference, so keeping it never redraws the row.
	final class Last { var metrics: ChatPositionHold.RowMetrics? }

	func body(content: Content) -> some View {
		let live = active && holder != nil
		content.onGeometryChange(for: ChatPositionHold.RowMetrics.self) { proxy in
			guard live else { return .zero }
			return ChatPositionHold.RowMetrics(
				width: proxy.size.width, height: proxy.size.height, maxY: proxy.frame(in: .scrollView).maxY)
		} action: { now in
			let before = last.metrics
			last.metrics = now
			guard live, let before, let request = ChatPositionHold.request(before: before, after: now) else { return }
			holder?.rowChanged(request)
		}
	}
}

extension View {
	/// A message that links GitHub may turn a chip into a card: keep the reader's place when it does.
	func holdingPositionForGitHub(_ active: Bool) -> some View {
		modifier(GitHubRowPositionHold(active: active))
	}
}

// MARK: The thread's scroll view

extension View {
	/// Tracks the scroll offset and lets the holder move it (iOS 18 and later). Earlier systems keep the old
	/// behaviour: the thread stays at the bottom and keeps its place when older messages load, nothing more.
	@ViewBuilder
	func holdingPosition(_ holder: ChatPositionHolder) -> some View {
		if #available(iOS 18, macOS 15, *) {
			modifier(ThreadPositionShift(holder: holder))
		} else {
			self
		}
	}
}

@available(iOS 18, macOS 15, *)
private struct ThreadPositionShift: ViewModifier {
	let holder: ChatPositionHolder
	@State private var position = ScrollPosition()

	func body(content: Content) -> some View {
		content
			.scrollPosition($position)
			// Not stored in view state: the offset changes every frame and a redraw per frame is what the
			// thread avoids elsewhere.
			.onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y } action: { _, offset in
				holder.offset = offset
			}
			.onAppear {
				holder.shift = { points in position.scrollTo(y: holder.offset + points) }
			}
	}
}
