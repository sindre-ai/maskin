import Foundation
import Testing

/// The GitHub chip, card and preview sheet must keep growing with the reader's text size. A fixed point size would
/// silently stop that at the largest sizes, and CI draws these views on a Mac, which does not scale text, so no
/// snapshot would notice. This reads the sources instead: every font in them comes from the shared scaling type
/// roles (`maskinText`, `maskinSymbol`, `MaskinTypeface` with a text style, or a system text style).
@Suite("GitHub fonts scale")
struct GitHubFontScalingTests {
	#if os(macOS)
	/// apps/apple, found from this file.
	private var root: URL {
		URL(fileURLWithPath: #filePath)
			.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
	}

	/// The card, the sheet, the card's shared parts and the chip.
	private let files = [
		"Sources/MaskinFeatures/Chats/LinkedGitHubCard.swift",
		"Sources/MaskinFeatures/Chats/LinkedChipSheet.swift",
		"Sources/MaskinFeatures/Chats/LinkedCardParts.swift",
		"Sources/MaskinUI/Markdown/MarkdownInternalLink.swift",
		"Sources/MaskinUI/Markdown/MarkdownChip.swift",
	]

	private func source(_ path: String) throws -> String {
		try String(contentsOf: root.appendingPathComponent(path), encoding: .utf8)
	}

	/// Code lines only: comments may mention a fixed size.
	private func code(_ path: String) throws -> [String] {
		try source(path).split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
			.filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
	}

	@Test("no fixed-size font in the chip, card or sheet")
	func noFixedSizes() throws {
		let banned = [".system(size", "Font.custom(", ".custom(\"", "UIFont", "NSFont", ".font(.system("]
		for path in files {
			for line in try code(path) {
				for pattern in banned {
					#expect(!line.contains(pattern), "\(path): \(line.trimmingCharacters(in: .whitespaces))")
				}
			}
		}
	}

	@Test("a type face call names the text style it scales with")
	func typefaceNamesItsStyle() throws {
		for path in files {
			for line in try code(path) where line.contains("MaskinTypeface.sans(") || line.contains("MaskinTypeface.mono(") {
				#expect(line.contains("relativeTo:"), "\(path): \(line.trimmingCharacters(in: .whitespaces))")
			}
		}
	}

	@Test("the card and the sheet draw their text through the shared roles")
	func cardAndSheetUseRoles() throws {
		for path in ["Sources/MaskinFeatures/Chats/LinkedGitHubCard.swift", "Sources/MaskinFeatures/Chats/LinkedChipSheet.swift"] {
			let text = try source(path)
			#expect(text.contains(".maskinText("), "\(path)")
			#expect(text.contains(".maskinSymbol("), "\(path)")
		}
	}
	#endif
}
