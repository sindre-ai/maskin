import Foundation

/// Wording for text that is not a SwiftUI literal: error sentences from stores, strings built in
/// models and formatters. SwiftUI `Text("literal")` looks itself up in the same catalog through the
/// environment locale; this does the same lookup by hand, for the language `UILanguageState` holds.
///
/// The catalog is `Localizable.xcstrings` in the app target, compiled into one `<lng>.lproj` per
/// language. Outside the app (`swift test`) there is no catalog, so every lookup returns the key,
/// which is the English text.
public enum L10n {
	/// The text for `key` in the current language, with `{{slot}}` values filled from `slots`.
	public static func tr(_ key: String, _ slots: [String: String] = [:]) -> String {
		string(key, language: UILanguageState.current, slots: slots)
	}

	/// Shared wording with a count, using the `<key>_one` / `<key>_other` forms of
	/// `packages/shared/i18n`. Danish and English both have exactly these two forms.
	public static func count(_ key: String, _ count: Int, _ slots: [String: String] = [:]) -> String {
		string(
			key, language: UILanguageState.current, count: count, slots: slots)
	}

	public static func string(
		_ key: String, language: UILanguage, count: Int? = nil, slots: [String: String] = [:],
		bundle: Bundle = .main
	) -> String {
		var lookupKey = key
		var values = slots
		if let count {
			lookupKey = key + (count == 1 ? "_one" : "_other")
			values["count"] = String(count)
		}
		let text = localized(lookupKey, language: language, bundle: bundle)
		return fill(text, values)
	}

	/// English is the source text: the key itself. Another language is looked up in its bundle;
	/// a missing entry falls back to the key rather than showing nothing.
	static func localized(_ key: String, language: UILanguage, bundle: Bundle) -> String {
		guard
			let path = bundle.path(forResource: language.rawValue, ofType: "lproj"),
			let languageBundle = Bundle(path: path)
		else { return key }
		return languageBundle.localizedString(forKey: key, value: key, table: nil)
	}

	/// Replaces `{{name}}` with its value. Whole sentences with slots, never sentences built from
	/// pieces, because Danish word order differs.
	static func fill(_ text: String, _ slots: [String: String]) -> String {
		guard !slots.isEmpty else { return text }
		var result = text
		for (name, value) in slots { result = result.replacingOccurrences(of: "{{\(name)}}", with: value) }
		return result
	}
}
