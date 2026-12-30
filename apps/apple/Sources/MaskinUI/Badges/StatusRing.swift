import MaskinDesign
import SwiftUI

/// The status as a ring that fills as the work moves on, like the web `StatusBadge` ring: dashed
/// for not started, a quarter for define, half for in progress, three quarters for in review, solid
/// with a tick for done, a cross for cancelled, a pause mark in the warning colour for blocked, a
/// dash for archived and a plain ring for a status the product does not know. Read aloud as
/// "Status {word}". Drawn on the web's 18 point grid and scaled with Dynamic Type.
public struct StatusRing: View {
	private let status: String
	@ScaledMetric(relativeTo: .caption) private var size: CGFloat = 16

	public init(_ status: String, size: CGFloat = 16) {
		self.status = status
		_size = ScaledMetric(wrappedValue: size, relativeTo: .caption)
	}

	public var body: some View {
		let stage = StatusStage(status: status)
		let unit = size / Self.grid
		let color = stage.color
		ZStack {
			// The outer ring, filled solid for done. Dashed only for work that has not started.
			Circle()
				.fill(stage == .done ? color : Color.clear)
				.overlay(
					Circle().stroke(
						color,
						style: StrokeStyle(lineWidth: 1.6 * unit, dash: stage == .todo ? [2.2 * unit, 2.2 * unit] : [])
					)
				)
				.padding(2.5 * unit)
			if let share = Self.fill(of: stage) {
				// A pie from twelve o'clock: a circle of radius 3 stroked 6 wide.
				Circle()
					.trim(from: 0, to: share)
					.stroke(color, lineWidth: 6 * unit)
					.rotationEffect(.degrees(-90))
					.padding(6 * unit)
			}
			if stage == .done {
				// The tick is drawn in the inverse of the ink (the card colour in each mode), not cut out of the disc:
				// a cut-out came out as a plain disc in dark mode.
				RingMark(stage: .done)
					.stroke(
						MaskinSurface.onInverse,
						style: StrokeStyle(lineWidth: 1.6 * unit, lineCap: .round, lineJoin: .round))
			} else if Self.hasMark(stage) {
				RingMark(stage: stage)
					.stroke(
						color,
						style: StrokeStyle(
							lineWidth: (stage == .cancelled ? 1.6 : 1.8) * unit, lineCap: .round, lineJoin: .round)
					)
			}
		}
		.compositingGroup()
		.frame(width: size, height: size)
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("Status \(MaskinStatus.label(for: status))")
	}

	private static let grid: CGFloat = 18

	/// How much of the pie is filled: a quarter, a half, three quarters.
	static func fill(of stage: StatusStage) -> CGFloat? {
		switch stage {
		case .define: 0.25
		case .progress: 0.5
		case .review: 0.75
		default: nil
		}
	}

	private static func hasMark(_ stage: StatusStage) -> Bool {
		stage == .cancelled || stage == .blocked || stage == .archived
	}
}

/// The marks inside the ring (a tick, a cross, a pause or a dash), on the web's 18 point grid.
private struct RingMark: Shape {
	let stage: StatusStage

	func path(in rect: CGRect) -> Path {
		let unit = min(rect.width, rect.height) / 18
		func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
			CGPoint(x: rect.minX + x * unit, y: rect.minY + y * unit)
		}
		var path = Path()
		switch stage {
		case .done:
			path.move(to: point(6, 9.2))
			path.addLine(to: point(8, 11.2))
			path.addLine(to: point(12, 7))
		case .cancelled:
			path.move(to: point(6.5, 6.5))
			path.addLine(to: point(11.5, 11.5))
			path.move(to: point(11.5, 6.5))
			path.addLine(to: point(6.5, 11.5))
		case .blocked:
			path.move(to: point(7.4, 6.4))
			path.addLine(to: point(7.4, 11.6))
			path.move(to: point(10.6, 6.4))
			path.addLine(to: point(10.6, 11.6))
		case .archived:
			path.move(to: point(6.5, 9))
			path.addLine(to: point(11.5, 9))
		default:
			break
		}
		return path
	}
}

#Preview("Status ring — light") { StatusRingGallery().preferredColorScheme(.light) }
#Preview("Status ring — dark") { StatusRingGallery().preferredColorScheme(.dark) }

private struct StatusRingGallery: View {
	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			ForEach(
				["backlog", "define", "in_progress", "in_review", "done", "cancelled", "blocked", "archived", "custom"],
				id: \.self
			) { status in
				HStack(spacing: MaskinSpace.s4) {
					StatusRing(status)
					Text(MaskinStatus.sentenceLabel(for: status)).maskinText(.caption).foregroundStyle(MaskinColor.ink)
				}
			}
		}
		.padding(MaskinSpace.s9)
		.background(MaskinSurface.grouped)
	}
}
