import Foundation
import MaskinAPI
import OpenAPIRuntime

/// Reads a GitHub pull request or issue from `GET /api/github-link-lookup`, which answers from the workspace's own
/// GitHub connection. The phone never calls GitHub. The generated operation's name stays inside this file; the store
/// sees `GitHubPreviewReading`.
public struct APIGitHubPreviews: GitHubPreviewReading {
	private let client: Client
	private let workspaceID: String

	public init(client: Client, workspaceID: String) {
		self.client = client
		self.workspaceID = workspaceID
	}

	public func read(_ link: GitHubLink) async -> GitHubPreviewReply {
		guard let query = Self.query(for: link) else { return .failed }
		do {
			let output = try await client.get_sol_api_sol_github_hyphen_link_hyphen_lookup(
				.init(query: query, headers: .init(x_hyphen_workspace_hyphen_id: workspaceID)))
			switch output {
			case .ok(let ok):
				// The server answers every refusal with 200 and { ok: false }, which parses to nothing: the plain chip stays.
				let data = try JSONEncoder().encode(try ok.body.json)
				return GitHubPreview.parse(data, for: link).map(GitHubPreviewReply.ok) ?? .unavailable
			// A 400 means this address cannot be asked about; any other answer is a failure to get one.
			case .badRequest: return .unavailable
			default: return .failed
			}
		} catch {
			return .failed
		}
	}

	/// Built apart from sending so tests can read it. The reference goes as parsed parts (owner, repo, kind, number),
	/// never as an address, and the client label is `ios`.
	static func query(for link: GitHubLink) -> Operations.get_sol_api_sol_github_hyphen_link_hyphen_lookup.Input.Query? {
		guard let kind = Operations.get_sol_api_sol_github_hyphen_link_hyphen_lookup.Input.Query.kindPayload(
			rawValue: link.routeKind)
		else { return nil }
		return .init(owner: link.owner, repo: link.repo, kind: kind, number: String(link.number), client: "ios")
	}
}
