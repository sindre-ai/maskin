import Foundation

/// When the message bar offers its full-screen view. A long message shows only six lines in the bar,
/// so the control appears once the text is long or the field has stopped growing.
public enum ComposerExpand {
	/// ASSUMED threshold from the spec (full-screen composer): 600 characters.
	public static let characterThreshold = 600

	/// The control shows at the character threshold, or when the field is as tall as its line cap.
	/// Six lines hold about 170 characters on a phone, so length alone would miss a short run of
	/// many lines. Heights are in points; a field not measured yet (zero) never counts as full.
	public static func shows(characterCount: Int, fieldHeight: Double, capHeight: Double) -> Bool {
		if characterCount >= characterThreshold { return true }
		guard fieldHeight > 0, capHeight > 0 else { return false }
		return fieldHeight >= capHeight - tolerance
	}

	/// The field and the measured six-line reference differ by a rounding step or two.
	static let tolerance = 2.0
}

extension ChatComposerModel {
	/// Puts the caret at the start of the text, so the full-screen view opens at the top.
	public func moveCaretToStart() {
		setText(text, selecting: 0..<0)
	}
}
