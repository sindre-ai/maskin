import MaskinCore
import MaskinUI
import SwiftUI

extension EnvironmentValues {
	/// What GitHub pull request and issue links resolve to. Nil in previews and tests: those links stay the plain chip.
	@Entry var githubPreviews: GitHubPreviewStore? = nil
}

/// One store per account and workspace, so a chat reopened a moment later still has what it read (a card at first
/// paint, with no chip step) and a different account never sees another's.
@MainActor
enum GitHubPreviewStores {
	private static var cache: [String: GitHubPreviewStore] = [:]
	private static var cachedActor: String?

	static func store(for environment: AppEnvironment) -> GitHubPreviewStore? {
		guard let workspaceId = environment.workspaceId else { return nil }
		let actor = environment.auth.session?.actorId
		// Another account signed in: nothing read for the last one is kept.
		if actor != cachedActor {
			cache.removeAll()
			cachedActor = actor
		}
		if let held = cache[workspaceId] { return held }
		let store = GitHubPreviewStore(
			reader: APIGitHubPreviews(
				baseURL: environment.baseURL, clientSource: environment.clientSource,
				credentials: environment.auth.credentialsProvider))
		cache[workspaceId] = store
		return store
	}

	/// The sheet a tap on a GitHub chip shows, once the reply is in. Nil until then (and for a reference that cannot
	/// be read), so the tap asks "Open this link?" as it always did.
	static func chipPreview(for link: GitHubLink, environment: AppEnvironment) -> AnyView? {
		guard let store = store(for: environment), let preview = store.preview(for: link) else { return nil }
		return AnyView(LinkedGitHubSheet(link: link, preview: preview))
	}
}
