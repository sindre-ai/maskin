import Foundation
import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI
import Testing
#if canImport(AppKit)
import AppKit
#endif

@testable import MaskinFeatures

private let pullLink = GitHubLink(url: URL(string: "https://github.com/sindre-ai/maskin/pull/2653")!)!
private let issueLink = GitHubLink(url: URL(string: "https://github.com/sindre-ai/maskin/issues/12")!)!

private func pull(_ state: GitHubPreview.State, title: String = "Chat links show their state and owner on the phone") -> GitHubPreview {
	GitHubPreview(
		kind: .pullRequest, repo: "sindre-ai/maskin", number: 2653, title: title, state: state, author: "octocat",
		headBranch: "feat/task-9baf1110-iphone-github-links", baseBranch: "main",
		updatedAt: Date(timeIntervalSinceNow: -7200))
}

private let anIssue = GitHubPreview(
	kind: .issue, repo: "sindre-ai/maskin", number: 12, title: "The preview sheet does not close on a swipe", state: .closed,
	author: "mona", updatedAt: Date(timeIntervalSinceNow: -86400 * 3))

@MainActor
@Suite("GitHub cards render")
struct GitHubCardSnapshotTests {
	/// The same layout pass the other linked-card snapshots use, so the CI images can be read at 390 wide.
	private func render<V: View>(_ view: V, width: CGFloat, dark: Bool, name: String, largest: Bool = false) async throws {
		#if canImport(AppKit)
		let framed = view
			.padding(MaskinSpace.s9)
			.frame(width: width)
			.background(MaskinSurface.grouped)
			.environment(\.colorScheme, dark ? .dark : .light)
			.environment(\.dynamicTypeSize, largest ? .accessibility5 : .large)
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
		let url = URL(fileURLWithPath: dir).appendingPathComponent("\(name)-\(Int(width))-\(dark ? "dark" : "light")\(largest ? "-largest" : "").png")
		try rep.representation(using: .png, properties: [:])?.write(to: url)
		#endif
	}

	@Test("a pull request card in each state and an issue card, at 390 wide, light and dark, default and largest text")
	func cards() async throws {
		for dark in [false, true] {
			for largest in [false, true] {
				let stack = VStack(spacing: MaskinSpace.s5) {
					LinkedGitHubCard(link: pullLink, preview: pull(.open))
					LinkedGitHubCard(link: pullLink, preview: pull(.merged))
					LinkedGitHubCard(link: pullLink, preview: pull(.closed))
					LinkedGitHubCard(link: pullLink, preview: pull(.draft))
					LinkedGitHubCard(link: issueLink, preview: anIssue)
				}
				.environment(\.linkedInBubble, true)
				try await render(stack, width: 390, dark: dark, name: "github-cards", largest: largest)
			}
		}
	}

	@Test("the preview sheet, at 390 wide, light and dark, default and largest text")
	func sheet() async throws {
		for dark in [false, true] {
			for largest in [false, true] {
				let sheet = LinkedGitHubSheet(link: pullLink, preview: pull(.open)).background(MaskinSurface.card)
				try await render(sheet, width: 390, dark: dark, name: "github-sheet", largest: largest)
			}
		}
	}

	@Test("chips in a sentence, with the state ring and without it, wrapped across lines")
	func chips() async throws {
		let text =
			"The fix is in [maskin #2653](https://github.com/sindre-ai/maskin/pull/2653), which builds on https://github.com/sindre-ai/maskin/issues/12 and on https://github.com/other/repo/pull/7 that nobody here can read."
		let info: @MainActor (URL) -> MarkdownLinkInfo? = { url in
			guard let link = GitHubLink(url: url) else { return nil }
			var info = MarkdownLinkInfo(symbol: link.symbol, kindLabel: link.kindLabel, title: link.title, leavesApp: true)
			switch link.number {
			case 2653: info.status = pull(.merged).statusKey
			case 12: info.status = anIssue.statusKey
			default: break
			}
			return info
		}
		for dark in [false, true] {
			for largest in [false, true] {
				let body = MarkdownContent(text, style: .chat).environment(\.markdownInternalLinkInfo, info)
				try await render(body, width: 390, dark: dark, name: "github-chips", largest: largest)
			}
		}
	}

	@Test("one chip frame with all four states, Open, Draft, Merged and Closed, light and dark, default and largest text")
	func chipStates() async throws {
		let states: [(Int, GitHubPreview.State)] = [(101, .open), (102, .draft), (103, .merged), (104, .closed)]
		let text = states.map { "[maskin #\($0.0)](https://github.com/sindre-ai/maskin/pull/\($0.0))" }
			.joined(separator: "  ")
		let info: @MainActor (URL) -> MarkdownLinkInfo? = { url in
			guard let link = GitHubLink(url: url), let state = states.first(where: { $0.0 == link.number })?.1 else {
				return nil
			}
			var info = MarkdownLinkInfo(symbol: link.symbol, kindLabel: link.kindLabel, title: link.title, leavesApp: true)
			info.status = pull(state).statusKey
			return info
		}
		for dark in [false, true] {
			for largest in [false, true] {
				let body = MarkdownContent(text, style: .chat).environment(\.markdownInternalLinkInfo, info)
				try await render(body, width: 390, dark: dark, name: "github-chip-states", largest: largest)
			}
		}
	}
}
