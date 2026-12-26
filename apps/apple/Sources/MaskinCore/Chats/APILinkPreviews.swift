import Foundation
import MaskinAPI

/// Takes a link preview off a message you sent, or puts it back. Plain `URLSession` like `APIChatAttention`: the
/// route is newer than the checked-in generated client.
public struct APILinkPreviews: Sendable {
	private let baseURL: URL
	private let clientSource: String
	private let credentials: MaskinCredentialsProvider
	private let session: URLSession

	public init(
		baseURL: URL, clientSource: String, credentials: @escaping MaskinCredentialsProvider,
		session: URLSession = .shared
	) {
		self.baseURL = baseURL
		self.clientSource = clientSource
		self.credentials = credentials
		self.session = session
	}

	/// `PATCH /api/conversations/{id}/messages/{messageId}/link-previews` with the address and `removed` or `ready`.
	/// Sender only; the server answers 403 for anyone else and 404 when the message has no preview for the address.
	public func setRemoved(conversationID: String, messageID: Int, address: String, removed: Bool) async throws {
		let body = try JSONEncoder().encode(["url": address, "status": removed ? "removed" : "ready"])
		let url = baseURL.appendingPathComponent("api/conversations/\(conversationID)/messages/\(messageID)/link-previews")
		let request = await makeRequest(url: url, method: "PATCH", body: body)
		let status: Int
		do {
			let (_, response) = try await session.data(for: request)
			status = (response as? HTTPURLResponse)?.statusCode ?? 0
		} catch {
			if error is CancellationError || (error as? URLError)?.code == .cancelled { throw error }
			throw ChatsError(L10n.tr("Couldn't reach Maskin. Check your connection and try again."))
		}
		guard (200..<300).contains(status) else { throw ChatsError(L10n.tr("Couldn't update the link preview."), status: status) }
	}

	/// Built apart from sending so tests can read the URL, headers and body.
	func makeRequest(url: URL, method: String, body: Data) async -> URLRequest {
		var request = URLRequest(url: url)
		request.httpMethod = method
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		request.setValue(clientSource, forHTTPHeaderField: "X-Client-Source")
		request.httpBody = body
		request.setValue("application/json", forHTTPHeaderField: "Content-Type")
		// Writes carry an idempotency key, so a retry cannot apply twice.
		request.setValue(IdempotencyKey.make(), forHTTPHeaderField: "Idempotency-Key")
		if let creds = await credentials() {
			request.setValue("Bearer \(creds.apiKey)", forHTTPHeaderField: "Authorization")
			if let workspaceId = creds.workspaceId { request.setValue(workspaceId, forHTTPHeaderField: "X-Workspace-Id") }
		}
		return request
	}
}

extension LinkCards {
	/// A picture address from a saved preview as something the phone can load. The server saves its own copy as a
	/// path (`/api/link-previews/<token>`), so it is read against the app's address; a full address is kept as it is.
	/// Anything that is not http(s) once resolved is nil, so a preview never loads from another kind of address.
	public static func assetURL(_ saved: String, base: URL?) -> URL? {
		let resolved: URL?
		if saved.hasPrefix("//") {
			// Starts with two slashes: another host, not a path on ours.
			return nil
		} else if saved.hasPrefix("/") {
			guard let base else { return nil }
			resolved = URL(string: saved, relativeTo: base)?.absoluteURL
		} else {
			resolved = URL(string: saved)
		}
		guard let resolved, let scheme = resolved.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
		return resolved
	}
}
