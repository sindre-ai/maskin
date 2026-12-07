import Foundation
import ImageIO
import UniformTypeIdentifiers

/// The agent's picture for the call card, handed from the app to the Live Activity extension.
///
/// The extension cannot fetch an image or run the app's avatar view, so at call start the app saves a
/// small picture of the agent into the shared App Group folder, named by the agent's id, and the card
/// reads it. No file means the agent has no picture (or it could not be fetched) and the card draws
/// the initial tile instead. Foundation and ImageIO only, because the extension links this too.
public enum CallAvatarFile {
	/// The App Group both the app and the extension are signed with.
	public static let appGroupIdentifier = "group.io.maskin.app"
	/// The folder inside the App Group that holds the picture for the call in progress.
	public static let directoryName = "CallAvatar"
	/// The long edge of the saved picture: 36 pt at 3x is 108 px, so this is sharp without being large.
	public static let maxPixels = 144
	/// A picture over this size is dropped rather than saved: the card is not worth a large file.
	public static let maxBytes = 128 * 1024

	/// The folder in the App Group container, or nil when this process isn't signed with the group.
	public static func sharedDirectory(fileManager: FileManager = .default) -> URL? {
		fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier)?
			.appendingPathComponent(directoryName, isDirectory: true)
	}

	/// The file name for an agent: its id with anything that is not a letter, digit, dash or underscore
	/// replaced, so an odd id can never point outside the folder.
	public static func fileName(for agentID: String) -> String {
		let safe = agentID.unicodeScalars.map { scalar -> Character in
			let allowed = CharacterSet.alphanumerics.contains(scalar) || scalar == "-" || scalar == "_"
			return allowed ? Character(scalar) : "_"
		}
		return "agent-" + String(safe) + ".img"
	}

	/// Saves `picture` for `agentID`, replacing any picture from an earlier call. Throws when the folder
	/// or the file cannot be written.
	public static func save(_ picture: Data, agentID: String, in directory: URL) throws {
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		clear(in: directory)
		var options: Data.WritingOptions = [.atomic]
		#if os(iOS)
			// Readable once the phone has been unlocked after boot: the card draws while it is locked.
			options.insert(.completeFileProtectionUntilFirstUserAuthentication)
		#endif
		try picture.write(to: directory.appendingPathComponent(fileName(for: agentID)), options: options)
	}

	/// The saved picture for `agentID`, or nil when there is none.
	public static func load(agentID: String, in directory: URL) -> Data? {
		try? Data(contentsOf: directory.appendingPathComponent(fileName(for: agentID)))
	}

	/// The saved picture for `agentID` in the App Group folder, or nil.
	public static func loadShared(agentID: String?) -> Data? {
		guard let agentID, let directory = sharedDirectory() else { return nil }
		return load(agentID: agentID, in: directory)
	}

	/// Removes every saved picture.
	public static func clear(in directory: URL) {
		let files = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
		for file in files {
			try? FileManager.default.removeItem(at: directory.appendingPathComponent(file))
		}
	}

	/// Shrinks a downloaded picture to `maxPixels` on the long edge without decoding it at full size,
	/// and encodes it as PNG (JPEG when that is over `maxBytes`). Nil when the bytes are not an image
	/// or no encoding fits.
	public static func prepare(_ original: Data, maxPixels: Int = maxPixels, maxBytes: Int = maxBytes) -> Data? {
		guard let source = CGImageSourceCreateWithData(original as CFData, [kCGImageSourceShouldCache: false] as CFDictionary)
		else { return nil }
		let options =
			[
				kCGImageSourceCreateThumbnailFromImageAlways: true,
				kCGImageSourceCreateThumbnailWithTransform: true,
				kCGImageSourceShouldCacheImmediately: true,
				kCGImageSourceThumbnailMaxPixelSize: maxPixels,
			] as CFDictionary
		guard let thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { return nil }
		for (type, quality) in [(UTType.png, 1.0), (UTType.jpeg, 0.8)] {
			let output = NSMutableData()
			guard let sink = CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil) else {
				continue
			}
			var properties: [CFString: Any] = [:]
			if type == .jpeg { properties[kCGImageDestinationLossyCompressionQuality] = quality }
			CGImageDestinationAddImage(sink, thumb, properties as CFDictionary)
			if CGImageDestinationFinalize(sink), output.length > 0, output.length <= maxBytes {
				return output as Data
			}
		}
		return nil
	}
}
