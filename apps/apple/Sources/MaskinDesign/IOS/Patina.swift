import SwiftUI

/// Gradients the token generator can't express. Hand-written beside the generated tokens, never in
/// them. The web has no gradients, so each one keeps its shape and is built only from generated
/// `MaskinColor` tokens (web `--brand`, `--brand-hover`, `--brand-subtle`, `--brand-subtle-foreground`
/// and friends): no hex values live in this file.
public enum MaskinGradient {
	/// A CSS `linear-gradient(<angle>deg, ...)` as a SwiftUI gradient: 0deg runs bottom to top,
	/// 90deg left to right, 180deg top to bottom.
	/// Unit-square start and end points for a CSS angle.
	static func points(angle: Double) -> (start: UnitPoint, end: UnitPoint) {
		let r = angle * .pi / 180
		let dx = sin(r) / 2
		let dy = -cos(r) / 2
		return (UnitPoint(x: 0.5 - dx, y: 0.5 - dy), UnitPoint(x: 0.5 + dx, y: 0.5 + dy))
	}

	static func css(angle: Double, _ stops: [Gradient.Stop]) -> LinearGradient {
		let p = points(angle: angle)
		return LinearGradient(stops: stops, startPoint: p.start, endPoint: p.end)
	}

	private static func even(_ colors: [Color]) -> [Gradient.Stop] {
		let last = Double(max(colors.count - 1, 1))
		return colors.enumerated().map { Gradient.Stop(color: $1, location: Double($0) / last) }
	}

	/// Unread badges (fill); pair with `MaskinColor.badgeFg`.
	public static let badge = css(angle: 150, even([MaskinColor.sig, MaskinColor.accentStrong]))

	/// The badge gradient's mid colour, for places that only take a flat fill (the system tab-bar badge
	/// cannot render a gradient). Pair with `MaskinColor.badgeFg`.
	public static let badgeSolid = MaskinColor.sig

	/// Every agent and user avatar (fill); pair with `MaskinColor.avFg`.
	public static let avatar = css(angle: 150, even([MaskinColor.sigTint, MaskinColor.rule]))

	/// An unseen brief card's fill; pair with `stFg` / `stLab`.
	public static let unseenBrief = css(
		angle: 165,
		[
			.init(color: MaskinColor.surfaceMuted, location: 0),
			.init(color: MaskinColor.sigTint, location: 0.55),
			.init(color: MaskinColor.sigTint, location: 1),
		])

	/// Loop progress ring stroke, top-leading to bottom-trailing.
	public static let ring = css(angle: 135, even([MaskinColor.sig, MaskinColor.accentDeep]))

	/// A paused loop's ring: flat grey.
	public static let ringPaused = MaskinColor.ruleStrong

	/// The recommended decision button: flat web `--primary`. Pair with `MaskinPatina.decisionInkText`.
	public static let decisionInk = css(
		angle: 180, even([MaskinColor.surfaceStrong, MaskinColor.surfaceStrong]))

	/// The Dynamic Island agent tile; white initial on top.
	public static let islandTile = css(angle: 150, even([MaskinColor.sig, MaskinColor.accentStrong]))

	/// The full-screen brief viewer's dark backdrop (dark in both modes): web `--brief-surface`.
	public static let briefViewer = css(
		angle: 170,
		[
			.init(color: MaskinColor.briefViewerTop, location: 0),
			.init(color: MaskinColor.briefViewerBottom, location: 0.7),
			.init(color: MaskinColor.briefViewerBottom, location: 1),
		])

	/// Outcome score card bars, left to right. Urgency is shade, not hue.
	public enum Outcome {
		public static let atRisk = css(angle: 90, even([MaskinColor.accentDeep, MaskinColor.accentStrong]))
		public static let needsYou = css(angle: 90, even([MaskinColor.accentStrong, MaskinColor.sig]))
		public static let onTrack = css(angle: 90, even([MaskinColor.sig, MaskinColor.sigTint]))
		public static let watch = css(angle: 90, even([MaskinColor.sigTint, MaskinColor.rule]))
	}
}

/// Colours the gradients and chat bubbles pair with. Built from generated `MaskinColor` tokens.
public enum MaskinPatina {
	/// An @mention inside your own ink bubble: a rule colour that reads on the inverse bubble in both modes.
	public static let mentionOnInverse = MaskinColor.ruleStrong
	/// A brief card's resting shadow (the card has no ring or border).
	public static let cardShadow = Color(
		light: RGBA(red: 0, green: 0, blue: 0, alpha: 0.08), dark: RGBA(red: 0, green: 0, blue: 0, alpha: 0.3))
	/// Label colour on `MaskinGradient.decisionInk`: the web `--primary-foreground`.
	public static let decisionInkText = MaskinColor.onSurfaceStrong
	/// The recommended decision button's shadow.
	public static let decisionShadow = Color(
		light: RGBA(red: 0, green: 0, blue: 0, alpha: 0.22), dark: RGBA(red: 0, green: 0, blue: 0, alpha: 0.4))
	/// Full-screen brief viewer accent (the dark-mode `--brand-subtle-foreground`, in both modes).
	public static let viewerAccent = MaskinColor.viewerAccent
	/// Brief viewer progress ring, start and end.
	public static let viewerRing = MaskinGradient.css(
		angle: 135,
		[
			.init(color: MaskinColor.viewerRingStart, location: 0),
			.init(color: MaskinColor.viewerRingEnd, location: 1),
		])
	/// Outcome dots by status.
	public static let dotAtRisk = MaskinColor.accentDeep
	public static let dotNeedsYou = MaskinColor.accentStrong
	public static let dotOnTrack = MaskinColor.sig
	public static let dotWatch = MaskinColor.ruleStrong
}

/// The ambient wash behind every root screen and sheet: three soft Patina radial glows over the
/// canvas, so Liquid Glass bars have colour to refract. Fixed (it never scrolls). Drawn as plain
/// canvas when Reduce Transparency is on.
public struct AmbientBackground: View {
	/// One radial glow, in CSS terms: radii as a fraction of the canvas width / height, centre as a
	/// fraction of both, fading to clear at `fade` of the radius.
	struct Layer: Equatable {
		var radiusX: Double
		var radiusY: Double
		var centerX: Double
		var centerY: Double
		var fade: Double
	}

	/// Bottom (behind the tab bar), top-leading, top-trailing: the prototype's three layers.
	static let bottom = Layer(radiusX: 0.90, radiusY: 0.22, centerX: 0.5, centerY: 1.04, fade: 0.75)
	static let topLeading = Layer(radiusX: 0.95, radiusY: 0.34, centerX: 0.12, centerY: 0, fade: 0.72)
	static let topTrailing = Layer(radiusX: 0.70, radiusY: 0.26, centerX: 1, centerY: 0.06, fade: 0.70)

	/// Sheets drop the bottom layer.
	let showsBottom: Bool
	@Environment(\.accessibilityReduceTransparency) private var reduceTransparency

	public init(showsBottom: Bool = true) { self.showsBottom = showsBottom }

	public var body: some View {
		ZStack {
			MaskinSurface.grouped
			if !reduceTransparency {
				GeometryReader { proxy in
					ZStack {
						if showsBottom { glow(Self.bottom, MaskinColor.wash3, in: proxy.size) }
						glow(Self.topLeading, MaskinColor.wash, in: proxy.size)
						glow(Self.topTrailing, MaskinColor.wash2, in: proxy.size)
					}
				}
			}
		}
		.ignoresSafeArea()
		.accessibilityHidden(true)
		.allowsHitTesting(false)
	}

	private func glow(_ layer: Layer, _ color: Color, in size: CGSize) -> some View {
		let rx = layer.radiusX * size.width
		let ry = layer.radiusY * size.height
		return Rectangle()
			.fill(
				RadialGradient(
					stops: [
						.init(color: color, location: 0),
						.init(color: color.opacity(0), location: layer.fade),
					], center: .center, startRadius: 0, endRadius: max(rx, 1))
			)
			.frame(width: rx * 2, height: rx * 2)
			.scaleEffect(x: 1, y: ry / max(rx, 1))
			.position(x: layer.centerX * size.width, y: layer.centerY * size.height)
	}
}

extension View {
	/// The ambient wash as this view's fixed backdrop. Use it where a screen used to set
	/// `MaskinSurface.grouped`; pass `showsBottom: false` on a sheet.
	public func ambientBackground(showsBottom: Bool = true) -> some View {
		background(AmbientBackground(showsBottom: showsBottom))
	}
}
