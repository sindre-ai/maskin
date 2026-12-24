import Foundation
import Observation

/// A language the app has text for. Danish and English only; the rule below gives English for
/// anything else. The same rule as `resolveUiLanguage` in `@maskin/shared` on the web.
public enum UILanguage: String, Sendable, CaseIterable, Equatable {
	case da
	case en

	/// The first of the phone's preferred languages (`Locale.preferredLanguages`, e.g. `da-DK`)
	/// that we have text for; English when none matches.
	public static func fromDevice(_ preferred: [String]) -> UILanguage {
		for tag in preferred {
			let code = tag.split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map { $0.lowercased() }
			if let code, let language = UILanguage(rawValue: code) { return language }
		}
		return .en
	}

	/// The saved choice wins; with none (Device) the phone's language decides.
	public static func resolve(saved: LanguageChoice, preferred: [String]) -> UILanguage {
		switch saved {
		case .danish: return .da
		case .english: return .en
		case .device: return fromDevice(preferred)
		}
	}

	/// The locale for dates, times and numbers. Danish is day first, 24 hour clock, 1.234,50.
	/// English keeps the phone's own locale when that is English, so English readers see no change.
	public var locale: Locale {
		switch self {
		case .da: return Locale(identifier: "da_DK")
		case .en:
			let current = Locale.current
			return current.language.languageCode?.identifier == "en" ? current : Locale(identifier: "en_US")
		}
	}
}

/// What the person picked in Settings. `device` is the default and is stored as "no choice".
public enum LanguageChoice: String, Sendable, CaseIterable, Equatable {
	case device
	case danish = "da"
	case english = "en"

	/// The value of the server field `language` on the person: `da`, `en` or null (Device).
	public init(serverValue: String?) {
		switch serverValue {
		case "da": self = .danish
		case "en": self = .english
		default: self = .device
		}
	}

	public var serverValue: String? {
		switch self {
		case .device: return nil
		case .danish: return "da"
		case .english: return "en"
		}
	}
}

/// What the UI language is right now, readable from any thread: wording lookups run in models and
/// formatters as well as in views. Written only by `UILanguageStore`.
public enum UILanguageState {
	private static let lock = NSLock()
	nonisolated(unsafe) private static var language: UILanguage = .fromDevice(Locale.preferredLanguages)

	public static var current: UILanguage {
		get { lock.withLock { language } }
		set { lock.withLock { language = newValue } }
	}
}

/// The person's language choice on this phone. Kept in `UserDefaults` so the first screen is
/// already in the right language, and overwritten by the saved choice after sign-in
/// (`ProfileLanguageAPI`). Screens read `language` and `locale`; changing the choice re-renders them.
@MainActor
@Observable
public final class UILanguageStore {
	public static let shared = UILanguageStore()

	static let storageKey = "ui.language.choice.v1"

	public private(set) var choice: LanguageChoice
	public private(set) var language: UILanguage

	@ObservationIgnored private let defaults: UserDefaults
	@ObservationIgnored private let preferred: @Sendable () -> [String]
	@ObservationIgnored private let publishesGlobally: Bool

	public init(
		defaults: UserDefaults = .standard,
		preferred: @escaping @Sendable () -> [String] = { Locale.preferredLanguages },
		publishesGlobally: Bool = true
	) {
		self.defaults = defaults
		self.preferred = preferred
		self.publishesGlobally = publishesGlobally
		let stored = LanguageChoice(serverValue: defaults.string(forKey: Self.storageKey))
		choice = stored
		language = UILanguage.resolve(saved: stored, preferred: preferred())
		if publishesGlobally { UILanguageState.current = language }
	}

	public var locale: Locale { language.locale }

	/// Sets the choice and re-resolves. Returns the change as (from, to) when the language that is
	/// shown changed, so the caller can report `language_changed`.
	@discardableResult
	public func setChoice(_ new: LanguageChoice) -> (from: UILanguage, to: UILanguage)? {
		let before = language
		choice = new
		if let value = new.serverValue { defaults.set(value, forKey: Self.storageKey) } else {
			defaults.removeObject(forKey: Self.storageKey)
		}
		return refresh(before: before)
	}

	/// The phone's language list changed (the person changed the phone language); only matters for Device.
	@discardableResult
	public func deviceLanguageChanged() -> (from: UILanguage, to: UILanguage)? {
		refresh(before: language)
	}

	private func refresh(before: UILanguage) -> (from: UILanguage, to: UILanguage)? {
		language = UILanguage.resolve(saved: choice, preferred: preferred())
		if publishesGlobally { UILanguageState.current = language }
		return language == before ? nil : (before, language)
	}
}
