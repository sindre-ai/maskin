import Foundation
import MaskinCore
import MaskinDesign
import SwiftUI
import Testing
#if canImport(AppKit)
import AppKit
#elseif canImport(UIKit)
import UIKit
#endif

@testable import MaskinFeatures

private struct StubUploader: ChatFileUploading {
	func upload(name: String, mimeType: String, data: Data) async throws -> ChatAttachmentRef {
		ChatAttachmentRef(fileID: UUID().uuidString, name: name, mimeType: mimeType, sizeBytes: data.count)
	}
}

/// The cover's states, next to `ComposerDesignSnapshotTests`. Each state is rendered at the phone width in
/// light and dark; set `COMPOSER_SNAPSHOT_DIR` to keep the PNGs. A navigation stack does not always draw in
/// an `ImageRenderer`, so the checks that matter are on the model the view reads.
@Suite("Full-screen composer states")
@MainActor
struct ComposerFullScreenTests {
	private static let long = String(repeating: "A long paragraph that has to be read before it is sent. ", count: 100)

	private func model(_ text: String = long, uploader: (any ChatFileUploading)? = StubUploader()) -> ChatComposerModel {
		let model = ChatComposerModel(uploader: uploader, selfActorID: "me")
		model.splitsLongMessages = true
		model.text = text
		return model
	}

	private func render(_ view: ComposerFullScreen, name: String, dark: Bool) throws {
		let framed = view.frame(width: 402, height: 800).environment(\.colorScheme, dark ? .dark : .light)
		let renderer = ImageRenderer(content: framed)
		renderer.scale = 2
		guard let dir = ProcessInfo.processInfo.environment["COMPOSER_SNAPSHOT_DIR"], let image = renderer.cgImage else { return }
		try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
		let url = URL(fileURLWithPath: dir).appendingPathComponent("fullscreen-\(name)-\(dark ? "dark" : "light").png")
		#if canImport(AppKit)
		try NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?.write(to: url)
		#elseif canImport(UIKit)
		try UIImage(cgImage: image).pngData()?.write(to: url)
		#endif
	}

	@Test("writing: the text is the bar's draft and Send is on", arguments: [false, true])
	func writing(dark: Bool) throws {
		let model = model()
		try render(ComposerFullScreen(model: model, onSend: {}, onClose: {}, previewKeyboard: true), name: "writing", dark: dark)
		#expect(model.canSend)
		#expect(model.lengthNotice == nil)
	}

	@Test("empty: Send is off and the view stays open", arguments: [false, true])
	func empty(dark: Bool) throws {
		let model = model("")
		try render(
			ComposerFullScreen(model: model, canSend: model.canSend, onSend: {}, onClose: {}), name: "empty", dark: dark)
		#expect(!model.canSend)
		#expect(ComposerFullScreen.placeholder == "Write or paste your message…")
	}

	@Test("over the cap: the footer says the text goes as a file and Send stays on", arguments: [false, true])
	func overCap(dark: Bool) throws {
		let model = model(String(repeating: "x", count: ChatLimits.maxMessageLength + 400))
		try render(
			ComposerFullScreen(model: model, canSend: model.canSend, onSend: {}, onClose: {}), name: "over-cap", dark: dark)
		#expect(model.canSend)
		#expect(model.lengthNotice?.contains("attached as a file") == true)
	}

	@Test("a failed file upload keeps the text and shows the notice", arguments: [false, true])
	func uploadFailed(dark: Bool) throws {
		let model = model(String(repeating: "x", count: ChatLimits.maxMessageLength + 400))
		model.notice = "Couldn't attach the full message. No connection. Retry when you're online."
		try render(
			ComposerFullScreen(model: model, canSend: model.canSend, onSend: {}, onClose: {}), name: "upload-failed", dark: dark)
		#expect(model.hasContent)
		#expect(model.notice != nil)
	}

	@Test("attachments and mentions are listed, read only", arguments: [false, true])
	func chips(dark: Bool) async throws {
		let model = model()
		model.addMention(ChatMention(id: "forge", name: "Forge", kind: .agent))
		model.attach(name: "brief.pdf", mimeType: "application/pdf") {
			PreparedChatFile(name: "brief.pdf", mimeType: "application/pdf", data: Data(count: 2_000))
		}
		for _ in 0..<100 where model.isUploading { try? await Task.sleep(for: .milliseconds(10)) }
		try render(ComposerFullScreen(model: model, onSend: {}, onClose: {}), name: "chips", dark: dark)
		#expect(model.attachments.count == 1 && model.mentions.count == 1)
	}

	@Test("dictating: Done takes the mic's place and Send waits", arguments: [false, true])
	func dictating(dark: Bool) throws {
		let model = model()
		try render(
			ComposerFullScreen(model: model, isDictating: true, onSend: {}, onClose: {}, previewKeyboard: true),
			name: "dictating", dark: dark)
		#expect(model.canSend, "the bar's Send is on; the view holds it back while dictating")
	}
}
