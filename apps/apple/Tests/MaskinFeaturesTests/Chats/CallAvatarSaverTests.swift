import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers

@testable import MaskinCore
@testable import MaskinFeatures

private func png(side: Int) -> Data {
	let context = CGContext(
		data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0,
		space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
	context.setFillColor(CGColor(red: 0.3, green: 0.6, blue: 0.5, alpha: 1))
	context.fill(CGRect(x: 0, y: 0, width: side, height: side))
	let output = NSMutableData()
	let sink = CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil)!
	CGImageDestinationAddImage(sink, context.makeImage()!, nil)
	CGImageDestinationFinalize(sink)
	return output as Data
}

private func scratch() -> URL {
	FileManager.default.temporaryDirectory.appendingPathComponent("call-avatar-saver-\(UUID().uuidString)")
}

@Suite("Call avatar saver")
struct CallAvatarSaverTests {
	private let url = URL(string: "https://example.test/avatar.png")!

	@Test func savesTheAgentsPictureForTheCard() async {
		let directory = scratch()
		defer { try? FileManager.default.removeItem(at: directory) }
		await CallAvatarSaver.save(agentID: "a1", pictureURL: url, directory: directory) { _ in png(side: 400) }
		#expect(CallAvatarFile.load(agentID: "a1", in: directory) != nil)
	}

	@Test func anAgentWithNoPictureLeavesNoFileAndDropsTheLastOne() async throws {
		let directory = scratch()
		defer { try? FileManager.default.removeItem(at: directory) }
		try CallAvatarFile.save(png(side: 20), agentID: "old", in: directory)
		await CallAvatarSaver.save(agentID: "a1", pictureURL: nil, directory: directory) { _ in nil }
		#expect(CallAvatarFile.load(agentID: "a1", in: directory) == nil)
		#expect(CallAvatarFile.load(agentID: "old", in: directory) == nil)
	}

	@Test func aFailedDownloadLeavesNoFile() async {
		let directory = scratch()
		defer { try? FileManager.default.removeItem(at: directory) }
		await CallAvatarSaver.save(agentID: "a1", pictureURL: url, directory: directory) { _ in nil }
		#expect(CallAvatarFile.load(agentID: "a1", in: directory) == nil)
	}

	@Test func somethingThatIsNotAPictureLeavesNoFile() async {
		let directory = scratch()
		defer { try? FileManager.default.removeItem(at: directory) }
		await CallAvatarSaver.save(agentID: "a1", pictureURL: url, directory: directory) { _ in Data("<html>".utf8) }
		#expect(CallAvatarFile.load(agentID: "a1", in: directory) == nil)
	}

	@Test func aBuildWithoutTheAppGroupDoesNothing() async {
		await CallAvatarSaver.save(agentID: "a1", pictureURL: url, directory: nil) { _ in
			Issue.record("nothing should be fetched")
			return nil
		}
	}
}
