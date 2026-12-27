import Foundation
import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI
import Testing
#if canImport(AppKit)
import AppKit
#endif

@testable import MaskinCore
@testable import MaskinFeatures

private let ws = "7d1f0c52-0e0a-4f43-9c1e-aaaaaaaaaaaa"
private let betID = "11111111-2222-3333-4444-555555555555"

/// A request long enough to pass the six-line cut: a title line, a link and bullet lines.
private let longRequest = """
	Draft the importer rollout note for the customer
	Write it for the Danish pilot teams, from the plan in [Importer rollout](https://maskin.io/\(ws)/objects/\(betID)).

	Cover these points:
	- what changes for the customer on the first day
	- which imports keep working as they are
	- who to ask when an import stops halfway
	- how long the old importer stays available
	- what we need back from them before the switch

	Keep it short and plain, no more than one page.
	"""

@MainActor
@Suite("Handoff open row renders")
struct HandoffOpenRowSnapshotTests {
	/// What the app gives a link to a looked-up bet: its type and status, which are what draw the chip's two dots.
	/// Without them the link falls back to a bold grey word, which the app never shows for an object.
	private static let linkInfo = MarkdownLinkInfo(
		symbol: "scope", kindLabel: "Bet", title: "Importer rollout", objectType: "bet", status: "active")

	/// Lays the view out in a hosting view (a real layout pass, so the six-line cut is measured, which
	/// `ImageRenderer` does not wait for) and writes a PNG.
	private func render<V: View>(_ view: V, width: CGFloat, dark: Bool, name: String) async throws {
		#if canImport(AppKit)
		let framed = view
			.padding(MaskinSpace.s9)
			.frame(width: width)
			.background(MaskinSurface.grouped)
			.environment(\.colorScheme, dark ? .dark : .light)
			.environment(\.markdownInternalLinkInfo, { _ in Self.linkInfo })
		let host = NSHostingView(rootView: framed)
		host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
		let window = NSWindow(
			contentRect: NSRect(x: 0, y: 0, width: width, height: 800), styleMask: [.borderless], backing: .buffered,
			defer: false)
		window.contentView = host
		for _ in 0..<25 {
			host.frame.size = NSSize(width: width, height: max(host.fittingSize.height, 10))
			host.layoutSubtreeIfNeeded()
			try? await Task.sleep(for: .milliseconds(100))
		}
		window.setContentSize(host.frame.size)
		guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else {
			Issue.record("no bitmap for \(name)")
			return
		}
		host.cacheDisplay(in: host.bounds, to: rep)
		let dir =
			ProcessInfo.processInfo.environment["CHATS_SNAPSHOT_DIR"] ?? NSTemporaryDirectory() + "chats-snapshots"
		try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
		let url = URL(fileURLWithPath: dir).appendingPathComponent("\(name)-\(Int(width))-\(dark ? "dark" : "light").png")
		try rep.representation(using: .png, properties: [:])?.write(to: url)
		#endif
	}

	@Test("an open row: activity, outcome, then the full request cut at six lines", arguments: [false, true])
	func openRow(dark: Bool) async throws {
		var session = SpawnedSession(
			id: "s1", status: "running", actorID: "relay", actorName: "Relay", actionPrompt: longRequest,
			startedAt: Date(), currentActivity: "Reading notes/importer.md")
		session.outcomeText = "Outline agreed, first draft saved to the importer doc."
		// The request has a title line, a body of more than six lines, and a link to show as a chip.
		#expect(session.requestBody.split(whereSeparator: \.isNewline).count > 6)
		#expect(session.requestBody.contains("](https://maskin.io/"))
		#expect(Self.linkInfo.objectType != nil && MarkdownChip.statusDot(for: Self.linkInfo.status) != nil)
		for width in [402.0, 820.0] {
			try await render(
				HandoffGroup(entries: [HandoffEntry(session)], startOpen: true), width: width, dark: dark,
				name: "handoff-open")
		}
	}
}
