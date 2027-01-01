import SwiftUI

/// iPhone surface and chrome names. Every value is a web token (see `MaskinColor` and
/// design-system/tokens/colors.json), so the canvas, cards and rules match the web app.
public enum MaskinSurface {
	/// Screen canvas behind grouped cards (web `--background`).
	public static let grouped = MaskinColor.surface
	/// Fixed light paper for a rendered HTML page. Agent-written pages often set no colours of their own, so they
	/// take the browser's black-on-white; this keeps them readable in dark mode. Same in both modes on purpose.
	public static let paper = Color(light: RGBA(0xFFFFFF), dark: RGBA(0xFFFFFF))
	/// Primary card on the canvas (web `--card`).
	public static let card = MaskinColor.surfaceMuted
	/// Inset well inside a card (web `--card`).
	public static let cardInset = MaskinColor.surfaceMuted
	/// Deeper inset, e.g. a held-note block (web `--muted`).
	public static let cardInset2 = MaskinColor.surfaceAlt
	/// Hairline between rows inside a card (web `--border-subtle`).
	public static let separator = MaskinColor.rule2
	/// Card / control border (web `--border`).
	public static let line = MaskinColor.rule
	/// Quiet fill for icon buttons and search fields (web `--foreground` at 6 / 8 percent).
	public static let fill = MaskinColor.surfaceFill
	/// Pressed / selected fill (web `--foreground` at 8 / 12 percent).
	public static let fillStrong = MaskinColor.surfaceFillStrong
	/// Inverted primary-action surface (web `--primary`) and its label (web `--primary-foreground`).
	public static let inverse = MaskinColor.surfaceStrong
	public static let onInverse = MaskinColor.onSurfaceStrong
	/// Fallback fill for glass surfaces where `glassEffect` is unavailable (web `--card` at 60 percent).
	public static let glassFallback = MaskinColor.glassFill
	/// Glass edge highlight: a white or faint-white hairline, neither blue nor grey.
	public static let glassBorder = Color(
		light: RGBA(red: 255, green: 255, blue: 255, alpha: 0.7),
		dark: RGBA(red: 255, green: 255, blue: 255, alpha: 0.08))
}
