import Foundation
import MaskinCore

/// Puts the agent's picture where the call card can read it. The Live Activity extension cannot fetch
/// an image, so at call start this downloads the agent's uploaded picture (a public, versioned
/// address), shrinks it and saves it into the shared App Group folder (`CallAvatarFile`). An agent
/// with no picture, a slow network or a build that isn't signed with the group saves nothing, and the
/// card draws the agent's initial tile instead. It never fails the call.
enum CallAvatarSaver {
	/// How long the card waits for the picture before starting without it.
	static let timeout: TimeInterval = 3

	static func save(
		agentID: String, pictureURL: URL?, directory: URL? = CallAvatarFile.sharedDirectory(),
		fetch: @Sendable (URL) async -> Data? = CallAvatarSaver.fetchData
	) async {
		guard let directory else { return }
		// Whatever an earlier call left is another agent's, or an old picture of this one.
		CallAvatarFile.clear(in: directory)
		guard let pictureURL, let downloaded = await fetch(pictureURL),
			let prepared = CallAvatarFile.prepare(downloaded)
		else { return }
		try? CallAvatarFile.save(prepared, agentID: agentID, in: directory)
	}

	@Sendable
	static func fetchData(_ url: URL) async -> Data? {
		var request = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: timeout)
		request.httpMethod = "GET"
		guard let (data, response) = try? await URLSession.shared.data(for: request),
			(response as? HTTPURLResponse)?.statusCode == 200
		else { return nil }
		return data
	}
}
