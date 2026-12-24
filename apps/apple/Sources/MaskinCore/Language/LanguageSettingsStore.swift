import Foundation
import Observation

/// The Language row in Settings: Device, Danish or English. A pick shows at once and is saved on
/// the person; if the save fails the pick goes back and `failed` is set.
@MainActor
@Observable
public final class LanguageSettingsStore {
	public let language: UILanguageStore
	public private(set) var isSaving = false
	public private(set) var failed = false

	@ObservationIgnored private let sync: LanguageSync
	@ObservationIgnored private let actorId: String

	public init(language: UILanguageStore = .shared, api: any ProfileLanguageAPI, actorId: String) {
		self.language = language
		self.sync = LanguageSync(store: language, api: api)
		self.actorId = actorId
	}

	public var choice: LanguageChoice { language.choice }

	public func choose(_ choice: LanguageChoice) async {
		guard !isSaving, choice != language.choice else { return }
		isSaving = true
		failed = false
		defer { isSaving = false }
		failed = !(await sync.choose(choice, actorId: actorId))
	}
}
