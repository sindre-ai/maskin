import Foundation
import MaskinAPI
import Observation
import OpenAPIRuntime

/// Flag ids the app reads. Same ids as `FLAGS` in `apps/dev/src/lib/feature-flags.ts`.
public enum FeatureFlagID {
	/// The one activity card in chat: a plain state line, Waiting for you, and one plain Steps list.
	public static let chatActivityV2 = "chat-activity-v2"
	/// Undo send in chat: a sent message is held for a few seconds behind an Undo bar.
	public static let chatUndoSend = "chat-undo-send"
	/// "Create view with agent" item in the items list, item and flow menus.
	public static let createViewWithAgent = "create-view-with-agent"
	/// Agents in the top row of the iOS share sheet.
	public static let iosShareSuggestions = "ios-share-suggestions"
	/// The redesigned chat header, thread unread state and picker style, on web and iPhone.
	public static let chatHeaderThreads = "chat-header-threads"
	/// A markdown file's card in chat reads like the file's page: page type scale, ruled tables and a
	/// 12 line clamp with Show all. Same id on web and iPhone.
	public static let chatFilePageLook = "chat-file-page-look"
}

/// Network seam for the resolved flags (`GET /api/feature-flags`).
public protocol FeatureFlagsAPI: Sendable {
	func flags() async throws -> [String: Bool]
}

/// Production source. The generated client's operation name stays inside this file.
public struct APIFeatureFlagsSource: FeatureFlagsAPI {
	private let client: Client

	public init(client: Client) { self.client = client }

	public func flags() async throws -> [String: Bool] {
		switch try await client.get_sol_api_sol_feature_hyphen_flags() {
		case .ok(let ok): return try ok.body.json.flags.additionalProperties
		default: throw FeatureFlagsError.unavailable
		}
	}
}

public enum FeatureFlagsError: Error, Equatable, Sendable {
	case unavailable
}

/// The flags resolved for the signed-in actor. Everything is off until a load succeeds, and a
/// failed load keeps what was last known, so a flaky network never switches a feature on.
@MainActor
@Observable
public final class FeatureFlagStore {
	public private(set) var flags: [String: Bool] = [:]
	@ObservationIgnored private let api: any FeatureFlagsAPI

	public init(api: any FeatureFlagsAPI) { self.api = api }

	public func isEnabled(_ id: String) -> Bool { flags[id] ?? false }

	public func load() async {
		guard let resolved = try? await api.flags() else { return }
		flags = resolved
	}

	/// Signed out or on another account: nothing stays on.
	public func reset() { flags = [:] }
}
