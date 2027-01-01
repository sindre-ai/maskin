import Foundation

/// How MaskinUI words its own sentences and formats its dates. MaskinUI cannot see MaskinCore, so it
/// reads the person's language the way `UILanguageStore` saves it (the same `UserDefaults` key, else
/// the phone's languages) and looks the English text up in the app's catalog like `L10n` does. With no
/// catalog (previews, `swift test`) the English text comes out unchanged, `{{slots}}` filled.
public enum MaskinWording {
	/// Where `UILanguageStore` keeps the saved choice ("da", "en"; absent means follow the phone).
	private static let storageKey = "ui.language.choice.v1"

	/// "da" or "en": the saved choice, else the first phone language we have text for, else English.
	static var languageCode: String {
		let supported = ["da", "en"]
		if let saved = UserDefaults.standard.string(forKey: storageKey), supported.contains(saved) { return saved }
		for tag in Locale.preferredLanguages {
			let code = tag.split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map { $0.lowercased() }
			if let code, supported.contains(code) { return code }
		}
		return "en"
	}

	/// Looks `key` (the English text) up in the person's language and fills the `{{slots}}`.
	public static func tr(_ key: String, _ slots: [String: String] = [:]) -> String {
		var text = key
		if languageCode == "da", let path = Bundle.main.path(forResource: "da", ofType: "lproj"),
			let bundle = Bundle(path: path)
		{
			text = bundle.localizedString(forKey: key, value: key, table: nil)
		}
		for (name, value) in slots { text = text.replacingOccurrences(of: "{{\(name)}}", with: value) }
		return text
	}

	/// The locale dates and numbers are shown in: Danish, or the phone's own English locale.
	public static var locale: Locale {
		if languageCode == "da" { return Locale(identifier: "da_DK") }
		let current = Locale.current
		return current.language.languageCode?.identifier == "en" ? current : Locale(identifier: "en_US")
	}

	/// The current calendar, with the shown language's week rules.
	public static var calendar: Calendar {
		var calendar = Calendar.current
		calendar.locale = locale
		return calendar
	}
}

/// Pure time formatting shared by `RelativeTime`; mirrors `relative-time.tsx` on the web.
public enum RelativeTimeFormatter {
	public enum Style: Sendable {
		/// "2h ago"
		case relative
		/// "2h" — age-column form; dates beyond `compactDayLimit` collapse to "Jan 15".
		case compact
		/// "08:44" today, "MON 14:12" within a week, "JUN 24" beyond.
		case clock
	}

	public static func string(
		for date: Date, now: Date = Date(), style: Style = .relative, compactDayLimit: Int = 30,
		calendar: Calendar = MaskinWording.calendar, locale: Locale = MaskinWording.locale
	) -> String {
		switch style {
		case .relative: relative(date, now: now, calendar: calendar, locale: locale)
		case .compact: compact(date, now: now, dayLimit: compactDayLimit, calendar: calendar, locale: locale)
		case .clock: clock(date, now: now, calendar: calendar, locale: locale)
		}
	}

	/// The calendar date in the device's own format, with no time: "25. nov. 2026" on a Danish phone,
	/// "Nov 25, 2026" on a US one. For property rows (Created, Last updated).
	public static func date(_ date: Date, calendar: Calendar = .current, locale: Locale = .current) -> String {
		format(date, template: "yMMMd", calendar: calendar, locale: locale)
	}

	private static func parts(_ date: Date, now: Date) -> (seconds: Int, minutes: Int, hours: Int, days: Int) {
		// Clamp so a date a few seconds in the future (clock skew) reads as "now".
		let seconds = max(0, Int(now.timeIntervalSince(date)))
		let minutes = seconds / 60
		let hours = minutes / 60
		return (seconds, minutes, hours, hours / 24)
	}

	static func relative(_ date: Date, now: Date, calendar: Calendar, locale: Locale) -> String {
		let p = parts(date, now: now)
		if p.seconds < 10 { return MaskinWording.tr("now") }
		if p.seconds < 60 { return MaskinWording.tr("{{seconds}}s ago", ["seconds": String(p.seconds)]) }
		if p.minutes < 60 { return MaskinWording.tr("{{minutes}}m ago", ["minutes": String(p.minutes)]) }
		if p.hours < 24 { return MaskinWording.tr("{{hours}}h ago", ["hours": String(p.hours)]) }
		if p.days < 30 { return MaskinWording.tr("{{days}}d ago", ["days": String(p.days)]) }
		return format(date, template: "yMMMd", calendar: calendar, locale: locale)
	}

	static func compact(_ date: Date, now: Date, dayLimit: Int, calendar: Calendar, locale: Locale) -> String {
		let p = parts(date, now: now)
		if p.minutes < 1 { return MaskinWording.tr("now") }
		if p.minutes < 60 { return MaskinWording.tr("{{minutes}}m", ["minutes": String(p.minutes)]) }
		if p.hours < 24 { return MaskinWording.tr("{{hours}}h", ["hours": String(p.hours)]) }
		if p.days < dayLimit { return MaskinWording.tr("{{days}}d", ["days": String(p.days)]) }
		return format(date, template: "MMMd", calendar: calendar, locale: locale)
	}

	static func clock(_ date: Date, now: Date, calendar: Calendar, locale: Locale) -> String {
		let time = format(date, template: "Hm", calendar: calendar, locale: locale)
		let days =
			calendar.dateComponents(
				[.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)
			).day ?? 0
		if days <= 0 { return time }
		if days <= 6 {
			return "\(format(date, template: "EEE", calendar: calendar, locale: locale).uppercased()) \(time)"
		}
		return format(date, template: "MMMd", calendar: calendar, locale: locale).uppercased()
	}

	private static func format(_ date: Date, template: String, calendar: Calendar, locale: Locale) -> String {
		let f = DateFormatter()
		f.calendar = calendar
		f.timeZone = calendar.timeZone
		f.locale = locale
		f.setLocalizedDateFormatFromTemplate(template)
		return f.string(from: date)
	}
}
