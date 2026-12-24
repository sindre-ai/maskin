import Foundation

/// Dates, times and numbers in the language the person sees: Danish is day first, a 24 hour clock,
/// week starting Monday and 1.234,50; English keeps the phone's own English locale. Use these (or
/// `UIFormat.locale` on a format style) instead of `Date.formatted(...)` and `Locale.current`,
/// which follow the phone and not the person's choice in Settings.
public enum UIFormat {
	/// The locale of the language the screens are shown in right now.
	public static var locale: Locale { UILanguageState.current.locale }

	/// A calendar whose week starts the way the language does (Monday for Danish).
	public static var calendar: Calendar {
		var calendar = Calendar(identifier: .gregorian)
		calendar.locale = locale
		return calendar
	}

	/// `Date.formatted(date:time:)` in the person's language.
	public static func date(
		_ date: Date, date dateStyle: Date.FormatStyle.DateStyle = .abbreviated,
		time timeStyle: Date.FormatStyle.TimeStyle = .omitted
	) -> String {
		date.formatted(Date.FormatStyle(date: dateStyle, time: timeStyle, locale: locale))
	}

	/// A date from a template such as `.dateTime.day().month(.abbreviated)`, in the person's language.
	public static func date(_ date: Date, _ style: Date.FormatStyle) -> String {
		date.formatted(style.locale(locale))
	}

	/// A number with the language's separators (Danish 1.234,5).
	public static func number<Value: BinaryFloatingPoint>(
		_ value: Value, fractionDigits: ClosedRange<Int> = 0...1
	) -> String {
		Double(value).formatted(.number.precision(.fractionLength(fractionDigits)).locale(locale))
	}

	public static func number(_ value: Int) -> String {
		value.formatted(.number.locale(locale))
	}

	/// An amount in `code` (a currency code), written the way the language writes amounts.
	public static func currency(_ value: Double, code: String, fractionDigits: Int? = nil) -> String {
		let style = FloatingPointFormatStyle<Double>.Currency(code: code, locale: locale)
		return value.formatted(fractionDigits.map { style.precision(.fractionLength($0)) } ?? style)
	}
}
