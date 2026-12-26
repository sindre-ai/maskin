import Foundation
import MaskinAPI

/// The person's saved language, on the server: `GET /api/actors/{id}` returns `language`
/// (`da`, `en` or null for Device) and `PATCH /api/actors/{id}` saves it for the caller's own record.
/// Hand-built on `SettingsHTTP`, like the default workspace: the generated body cannot send
/// `language: null`, which is how Device is saved.
public protocol ProfileLanguageAPI: Sendable {
	func load(actorId: String) async throws -> LanguageChoice
	func save(actorId: String, choice: LanguageChoice, idempotencyKey: String) async throws
}

public struct APIProfileLanguageSource: ProfileLanguageAPI {
	private let http: SettingsHTTP
	public init(http: SettingsHTTP) { self.http = http }

	private struct ActorLanguage: Decodable { var language: String? }

	public func load(actorId: String) async throws -> LanguageChoice {
		let (data, status) = try await http.send("GET", "api/actors/\(actorId)")
		guard (200..<300).contains(status) else {
			throw SettingsHTTP.error(status: status, data: data, fallback: "Couldn't read your language.")
		}
		return LanguageChoice(serverValue: try SettingsHTTP.decode(ActorLanguage.self, data).language)
	}

	public func save(actorId: String, choice: LanguageChoice, idempotencyKey: String) async throws {
		let json: [String: Any] = ["language": choice.serverValue.map { $0 as Any } ?? NSNull()]
		let body = try JSONSerialization.data(withJSONObject: json)
		let (data, status) = try await http.send(
			"PATCH", "api/actors/\(actorId)", body: body, key: idempotencyKey)
		guard (200..<300).contains(status) else {
			throw SettingsHTTP.error(status: status, data: data, fallback: "Couldn't save your language.")
		}
	}
}

/// Keeps the phone and the server in step: reads the saved choice after sign-in, saves a change.
@MainActor
public struct LanguageSync {
	let store: UILanguageStore
	let api: any ProfileLanguageAPI

	public init(store: UILanguageStore = .shared, api: any ProfileLanguageAPI) {
		self.store = store
		self.api = api
	}

	/// After sign-in: the saved choice overwrites the one kept on the phone. A failed read keeps
	/// what the phone has. Not a switch by the person, so nothing is reported (the web does the same).
	public func pull(actorId: String) async {
		guard let saved = try? await api.load(actorId: actorId) else { return }
		store.setChoice(saved)
	}

	/// A pick in Settings: shown at once, saved on the person, put back if the save fails.
	/// Returns false when it failed.
	public func choose(_ choice: LanguageChoice, actorId: String) async -> Bool {
		let previous = store.choice
		report(store.setChoice(choice), choice: choice)
		do {
			try await api.save(actorId: actorId, choice: choice, idempotencyKey: UUID().uuidString)
			return true
		} catch {
			store.setChoice(previous)
			return false
		}
	}

	private func report(_ change: (from: UILanguage, to: UILanguage)?, choice: LanguageChoice) {
		guard let change else { return }
		Analytics.shared.languageChanged(
			from: change.from, to: change.to, source: choice == .device ? "device" : "setting")
	}
}
