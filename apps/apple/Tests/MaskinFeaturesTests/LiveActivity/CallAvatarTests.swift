import CoreGraphics
import Foundation
import ImageIO
import MaskinCore
import MaskinDesign
import SwiftUI
import Testing
import UniformTypeIdentifiers

// CallAvatar.swift and LiveActivityBrand.swift live in Apps/MaskinLiveActivity (the extension target).
// The two files beside this one are symlinks to them, so the same code compiles here and renders on
// the host. The card's buttons are Live Activity intents, which only exist on iOS, so the pictures
// show the part of the card this task changes: the avatar, the name over the timer, in a card frame.

/// A solid square PNG, standing in for the picture the app saved.
private func samplePicture(side: Int = 144) -> Data {
	let context = CGContext(
		data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0,
		space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
	context.setFillColor(CGColor(red: 0.85, green: 0.45, blue: 0.2, alpha: 1))
	context.fill(CGRect(x: 0, y: 0, width: side, height: side))
	context.setFillColor(CGColor(red: 0.1, green: 0.2, blue: 0.5, alpha: 1))
	context.fillEllipse(in: CGRect(x: side / 4, y: side / 4, width: side / 2, height: side / 2))
	let output = NSMutableData()
	let sink = CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil)!
	CGImageDestinationAddImage(sink, context.makeImage()!, nil)
	CGImageDestinationFinalize(sink)
	return output as Data
}

/// The card's left side: the avatar over the name and a timer, on the card's surface.
private struct CardFrame: View {
	let name: String
	let picture: Data?
	let phase: LiveCallActivityState.Phase
	var size: CGFloat = 36

	var body: some View {
		HStack(spacing: MaskinSpace.s5) {
			CallAvatar(name: name, picture: picture, phase: phase, size: size)
			VStack(alignment: .leading, spacing: 0) {
				Text(name).maskinText(.headline).foregroundStyle(MaskinColor.ink).lineLimit(1)
				Text("12:34").maskinText(.caption).foregroundStyle(MaskinColor.ink4)
			}
			Spacer(minLength: MaskinSpace.s4)
		}
		.padding(.horizontal, MaskinSpace.s7)
		.padding(.vertical, MaskinSpace.s4)
		.frame(width: 360, height: 72)
		.background(MaskinSurface.card)
	}
}

@MainActor
private func png<V: View>(_ view: V, dark: Bool, name: String) throws {
	let renderer = ImageRenderer(content: view.environment(\.colorScheme, dark ? .dark : .light))
	renderer.scale = 3
	let image = try #require(renderer.cgImage)
	let dir = URL(
		fileURLWithPath: ProcessInfo.processInfo.environment["CALLCARD_SNAPSHOT_DIR"] ?? NSTemporaryDirectory(),
		isDirectory: true)
	try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
	let url = dir.appendingPathComponent("\(name)-\(dark ? "dark" : "light").png")
	let sink = try #require(CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil))
	CGImageDestinationAddImage(sink, image, nil)
	#expect(CGImageDestinationFinalize(sink))
}

@MainActor
@Suite("Call card avatar")
struct CallAvatarTests {
	@Test func aSavedPictureBecomesTheAvatar() {
		#expect(CallAvatar.image(from: samplePicture()) != nil)
	}

	@Test func noPictureOrBrokenBytesGiveTheInitialTile() {
		#expect(CallAvatar.image(from: nil) == nil)
		#expect(CallAvatar.image(from: Data("not an image".utf8)) == nil)
	}

	@Test func phaseShowsAsOpacity() {
		#expect(CallAvatar.opacity(for: .speaking) == 1)
		#expect(CallAvatar.opacity(for: .listening) == 0.8)
		#expect(CallAvatar.opacity(for: .thinking) == 0.8)
		#expect(CallAvatar.opacity(for: .muted) == 0.4)
		#expect(CallAvatar.opacity(for: .connecting) == 0.4)
		#expect(CallAvatar.opacity(for: .reconnecting) == 0.4)
	}

	@Test func theCardWithAPictureRenders() throws {
		for dark in [false, true] {
			try png(
				CardFrame(name: "Relay", picture: samplePicture(), phase: .speaking), dark: dark,
				name: "call-card-picture-speaking")
			try png(
				CardFrame(name: "Relay", picture: samplePicture(), phase: .listening), dark: dark,
				name: "call-card-picture-listening")
		}
	}

	@Test func theCardWithoutAPictureShowsTheInitialTile() throws {
		for dark in [false, true] {
			try png(
				CardFrame(name: "Relay", picture: nil, phase: .listening), dark: dark,
				name: "call-card-initial-listening")
			try png(
				CardFrame(name: "Maskin", picture: nil, phase: .listening), dark: dark, name: "call-card-logo-tile")
		}
	}

	@Test func theIslandSizesRender() throws {
		try png(
			HStack(spacing: 12) {
				CallAvatar(name: "Relay", picture: samplePicture(), phase: .speaking, size: 20)
				CallAvatar(name: "Relay", picture: nil, phase: .listening, size: 20)
			}
			.padding(8).background(Color.black),
			dark: true, name: "call-island-compact-and-minimal")
	}
}
