import CoreGraphics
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
private let postID = "11111111-2222-3333-4444-666666666666"

private struct NoObjects: ObjectDraftsRemote {
	func detail(objectId: String) async throws -> ObjectDetail { throw ObjectsError(ObjectsRemoteMessages.notFound) }
	func approve(objectId: String, contentHash: String, idempotencyKey: String) async throws -> ObjectPreview {
		throw ObjectApprovalError.changed
	}
}

private struct NoFiles: FilesRemote {
	func file(id: String) async throws -> FileDetail { throw ObjectsError(ObjectsRemoteMessages.notFound) }
	func summaries(ids: [String]) async throws -> [FileSummary] { [] }
}

/// A flat gradient stands in for a post picture, so the media block has something to lay out.
private let samplePicture: DecodedImage = {
	let context = CGContext(
		data: nil, width: 800, height: 600, bitsPerComponent: 8, bytesPerRow: 0,
		space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
	let colors = [CGColor(red: 0.18, green: 0.45, blue: 0.95, alpha: 1), CGColor(red: 0.95, green: 0.55, blue: 0.2, alpha: 1)]
	let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray, locations: [0, 1])!
	context.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: 800, y: 600), options: [])
	return DecodedImage(context.makeImage()!)
}()

private func picture(_ n: Int) -> ObjectPreview.Media {
	.init(fileId: "pic\(n)", name: "photo-\(n).jpg", mimeType: "image/jpeg")
}

private let postText =
	"We shipped the pilot plan today.\n\nTwo teams start on the 24th, we review after four weeks and decide on the rest then. Thank you to everyone who gave notes.\n\n#pilot #product"

/// A post draft for one network, as the server sends it: the network's own kind, limit and rule.
private func draft(_ network: ObjectPreview.PostNetwork, pictures: Int = 1, body: String = postText) -> ObjectPreview {
	let (kind, label, limit): (String, String, Int) =
		switch network {
		case .linkedin: ("linkedin_post", "LinkedIn post", 3_000)
		case .instagram: ("instagram_post", "Instagram post", 2_200)
		case .facebook: ("facebook_post", "Facebook post", 63_206)
		}
	return ObjectPreview(
		kind: kind, label: label, body: body,
		missing: network == .instagram && pictures == 0 ? ["Picture"] : [], contentHash: "p-\(kind)",
		media: pictures == 0 ? [] : (1...pictures).map(picture),
		author: .init(name: "Sam Rivera", headline: network == .linkedin ? "Head of Product at Acme" : nil),
		maxLength: limit)
}

/// Draws the iPhone post card for LinkedIn, Instagram and Facebook (plain, with the reader's edit, over
/// the limit) to PNG files. The CI job uploads them as an artifact for the design check. Layout,
/// wording and the limit counter show up here; the keyboard bar and live tap-to-edit do not.
@MainActor
@Suite("Post cards render")
struct PostCardSnapshotTests {
	private func render<V: View>(_ view: V, width: CGFloat, dark: Bool, name: String) async throws {
		#if canImport(AppKit)
		let framed = view
			.padding(MaskinSpace.s9)
			.frame(width: width)
			.background(MaskinSurface.grouped)
			.environment(\.colorScheme, dark ? .dark : .light)
			.environment(\.dynamicTypeSize, .large)
			.environment(\.attachmentImages, AttachmentImages(cached: { _ in samplePicture }, load: { _ in samplePicture }))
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
		let png = try #require(rep.representation(using: .png, properties: [:]))
		try png.write(to: url)
		#expect(FileManager.default.fileExists(atPath: url.path))
		#endif
	}

	private func card(_ preview: ObjectPreview, edited: DraftEdit? = nil) -> some View {
		let object = WorkObject(id: postID, type: "task", title: "Post draft", content: preview.body, status: "draft")
		return LinkedSendDraftCard(object: object, preview: preview, edited: edited, agentName: "Relay", onSkipped: {})
	}

	@Test("each network's post card, plain, with the reader's edit and over the limit, at phone width, light and dark")
	func postCards() async throws {
		let store = LinkedItemStore(objects: NoObjects(), files: NoFiles(), workspaceID: { ws })
		for network in ObjectPreview.PostNetwork.allCases {
			let plain = draft(network, pictures: network == .instagram ? 3 : 1)
			var edit = DraftEdit(preview: plain)
			edit.body = "We shipped the pilot plan. Two teams start on the 24th and we review after four weeks."
			// A small limit, so the over-limit line shows without a 63,000 character body.
			var small = plain
			small.maxLength = 120
			var over = DraftEdit(preview: small)
			over.body = String(repeating: "A post that runs past what the network allows. ", count: 5)
			for dark in [false, true] {
				let content = VStack(alignment: .leading, spacing: MaskinSpace.s7) {
					card(plain)
					card(plain, edited: edit)
					card(small, edited: over)
				}
				.environment(\.linkedItems, store)
				try await render(content, width: 375, dark: dark, name: "post-card-\(network.rawValue)")
			}
		}
	}

	@Test("an Instagram post with no picture lists it as missing and cannot be approved")
	func instagramWithoutPicture() async throws {
		let store = LinkedItemStore(objects: NoObjects(), files: NoFiles(), workspaceID: { ws })
		let preview = draft(.instagram, pictures: 0)
		#expect(preview.missing == ["Picture"])
		for dark in [false, true] {
			let content = card(preview).environment(\.linkedItems, store)
			try await render(content, width: 375, dark: dark, name: "post-card-instagram-no-picture")
		}
	}
}
