import Foundation

/// Agent profile pictures kept in the App Group, so the share sheet shows them without waiting
/// on the network and the app can wear them on the agents it offers in the system share sheet.
/// The app fills it (`refresh`) whenever it loads the workspace's agents; the extension only reads.
/// The picture address is versioned, so the file name carries it: a new picture is a new file and
/// the old one is removed. Foundation only, because the extension links this too.
public struct ShareAgentPictures: Sendable {
	/// The folder inside the App Group that holds the pictures.
	public static let directoryName = "SharePictures"
	/// A picture over this size is skipped: the sheet shows it at most 72 pt wide.
	public static let maxBytes = 512 * 1024

	private let directory: URL

	public init(directory: URL) { self.directory = directory }

	/// The cache in the App Group, or nil when this process isn't signed with the group.
	public static func shared() -> ShareAgentPictures? {
		FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: ShareQueue.appGroupIdentifier)
			.map { ShareAgentPictures(directory: $0.appendingPathComponent(directoryName, isDirectory: true)) }
	}

	/// Letters, digits, dash and underscore only, so an odd id or address never leaves the folder.
	static func safe(_ text: String) -> String {
		String(
			text.unicodeScalars.map { scalar -> Character in
				let allowed = CharacterSet.alphanumerics.contains(scalar) || scalar == "-" || scalar == "_"
				return allowed ? Character(scalar) : "_"
			})
	}

	private static func prefix(for agentID: String) -> String { "agent-" + safe(agentID) + "--" }

	private func fileURL(for agent: ShareAgent) -> URL? {
		guard let url = agent.pictureURL else { return nil }
		return directory.appendingPathComponent(
			Self.prefix(for: agent.id) + Self.safe(url.absoluteString) + ".img")
	}

	/// The saved picture of `agent`, or nil when it has none or it is not saved yet.
	public func localURL(for agent: ShareAgent) -> URL? {
		guard let file = fileURL(for: agent), FileManager.default.fileExists(atPath: file.path) else { return nil }
		return file
	}

	/// The saved picture of the agent with this id, whatever its address was when saved.
	public func localURL(forAgentID id: String) -> URL? {
		let prefix = Self.prefix(for: id)
		let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
		return names.first { $0.hasPrefix(prefix) }.map { directory.appendingPathComponent($0) }
	}

	/// The address the sheet should draw: the saved file when there is one, else the picture's own address.
	public func displayURL(for agent: ShareAgent) -> URL? { localURL(for: agent) ?? agent.pictureURL }

	/// Saves the pictures that are missing and removes the ones nobody uses any more (a changed or
	/// deleted picture, a deleted agent). A failed download is skipped; the next refresh tries again.
	public func refresh(
		agents: [ShareAgent], fetch: @Sendable (URL) async throws -> Data = { try await URLSession.shared.data(from: $0).0 }
	) async {
		let fileManager = FileManager.default
		try? fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
		var wanted = Set<String>()
		for agent in agents {
			guard let url = agent.pictureURL, let file = fileURL(for: agent) else { continue }
			wanted.insert(file.lastPathComponent)
			guard !fileManager.fileExists(atPath: file.path) else { continue }
			guard let data = try? await fetch(url), !data.isEmpty, data.count <= Self.maxBytes else { continue }
			try? data.write(to: file, options: .atomic)
		}
		let existing = (try? fileManager.contentsOfDirectory(atPath: directory.path)) ?? []
		for name in existing where !wanted.contains(name) {
			try? fileManager.removeItem(at: directory.appendingPathComponent(name))
		}
	}

	/// Sign-out: nothing of this account stays on the phone.
	public func removeAll() { try? FileManager.default.removeItem(at: directory) }
}
