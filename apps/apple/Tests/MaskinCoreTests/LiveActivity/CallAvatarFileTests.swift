import CoreGraphics
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers

@testable import MaskinCore

/// A solid square PNG of `side` pixels, standing in for a downloaded picture.
private func picture(side: Int) throws -> Data {
	let context = try #require(
		CGContext(
			data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0,
			space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
	context.setFillColor(CGColor(red: 0.2, green: 0.5, blue: 0.4, alpha: 1))
	context.fill(CGRect(x: 0, y: 0, width: side, height: side))
	let image = try #require(context.makeImage())
	let output = NSMutableData()
	let sink = try #require(CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil))
	CGImageDestinationAddImage(sink, image, nil)
	#expect(CGImageDestinationFinalize(sink))
	return output as Data
}

private func pixelSize(of data: Data) throws -> (width: Int, height: Int) {
	let source = try #require(CGImageSourceCreateWithData(data as CFData, nil))
	let props = try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
	return (props[kCGImagePropertyPixelWidth] as? Int ?? 0, props[kCGImagePropertyPixelHeight] as? Int ?? 0)
}

private func scratchDirectory() -> URL {
	FileManager.default.temporaryDirectory
		.appendingPathComponent("call-avatar-\(UUID().uuidString)", isDirectory: true)
}

@Suite("Call card avatar file")
struct CallAvatarFileTests {
	@Test func savesAPictureByAgentIDAndReadsItBack() throws {
		let directory = scratchDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		let data = try picture(side: 20)
		try CallAvatarFile.save(data, agentID: "agent-1", in: directory)
		#expect(CallAvatarFile.load(agentID: "agent-1", in: directory) == data)
	}

	@Test func anotherAgentHasNoPicture() throws {
		let directory = scratchDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		try CallAvatarFile.save(try picture(side: 20), agentID: "agent-1", in: directory)
		#expect(CallAvatarFile.load(agentID: "agent-2", in: directory) == nil)
	}

	@Test func aNewCallReplacesThePictureOfTheLastOne() throws {
		let directory = scratchDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		try CallAvatarFile.save(try picture(side: 20), agentID: "agent-1", in: directory)
		try CallAvatarFile.save(try picture(side: 24), agentID: "agent-2", in: directory)
		#expect(CallAvatarFile.load(agentID: "agent-1", in: directory) == nil)
		#expect(CallAvatarFile.load(agentID: "agent-2", in: directory) != nil)
	}

	@Test func clearingRemovesEverything() throws {
		let directory = scratchDirectory()
		defer { try? FileManager.default.removeItem(at: directory) }
		try CallAvatarFile.save(try picture(side: 20), agentID: "agent-1", in: directory)
		CallAvatarFile.clear(in: directory)
		#expect(CallAvatarFile.load(agentID: "agent-1", in: directory) == nil)
	}

	@Test func anOddIDCannotLeaveTheFolder() {
		let name = CallAvatarFile.fileName(for: "../../etc/passwd")
		#expect(!name.contains("/"))
		#expect(!name.contains(".."))
		#expect(CallAvatarFile.fileName(for: "3f2a-9c") == "agent-3f2a-9c.img")
	}

	@Test func shrinksALargePictureToTheCardSize() throws {
		let prepared = try #require(CallAvatarFile.prepare(try picture(side: 600)))
		let size = try pixelSize(of: prepared)
		#expect(max(size.width, size.height) <= CallAvatarFile.maxPixels)
		#expect(prepared.count <= CallAvatarFile.maxBytes)
	}

	@Test func somethingThatIsNotAnImageIsRefused() {
		#expect(CallAvatarFile.prepare(Data("not a picture".utf8)) == nil)
	}
}
