import Foundation
import MaskinAPI

/// Reads a GitHub pull request or issue from `GET /api/github-link-lookup`, which answers from the workspace's own
/// GitHub connection. The phone never calls GitHub. Plain `URLSession`, like `APILinkPreviews`: the route is newer
/// than the checked-in generated client, and the sandbox that wrote this had no Swift to regenerate it. Replace this
/// struct with the generated operation once the client is regenerated from the server task's API spec entry.
public struct APIGitHubPreviews: GitHubPreviewReading {
	static let path = "api/github-link-lookup"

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

	public func read(_ link: GitHubLink) async -> GitHubPreviewReply {
		guard let request = await makeRequest(for: link) else { return .failed }
		do {
			let (data, response) = try await session.data(for: request)
			let status = (response as? HTTPURLResponse)?.statusCode ?? 0
			// The server answers every refusal with 200 and { ok: false }. A 400 means this address cannot be asked
			// about; any other code is a failure to get an answer. Either way the plain chip stays.
			guard status == 200 else { return status == 400 ? .unavailable : .failed }
			return GitHubPreview.parse(data, for: link).map(GitHubPreviewReply.ok) ?? .unavailable
		} catch {
			return .failed
		}
	}

	/// Built apart from sending so tests can read the address and headers. The reference goes as parsed parts
	/// (owner, repo, kind, number), never as an address, and the client label is `ios`.
	func makeRequest(for link: GitHubLink) async -> URLRequest? {
		guard var components = URLComponents(url: baseURL.appendingPathComponent(Self.path), resolvingAgainstBaseURL: false)
		else { return nil }
		components.queryItems = [
			URLQueryItem(name: "owner", value: link.owner),
			URLQueryItem(name: "repo", value: link.repo),
			URLQueryItem(name: "kind", value: link.routeKind),
			URLQueryItem(name: "number", value: String(link.number)),
			URLQueryItem(name: "client", value: "ios"),
		]
		guard let url = components.url else { return nil }
		var request = URLRequest(url: url)
		request.httpMethod = "GET"
		request.setValue("application/json", forHTTPHeaderField: "Accept")
		request.setValue(clientSource, forHTTPHeaderField: "X-Client-Source")
		if let creds = await credentials() {
			request.setValue("Bearer \(creds.apiKey)", forHTTPHeaderField: "Authorization")
			if let workspaceId = creds.workspaceId { request.setValue(workspaceId, forHTTPHeaderField: "X-Workspace-Id") }
		}
		return request
	}
}
