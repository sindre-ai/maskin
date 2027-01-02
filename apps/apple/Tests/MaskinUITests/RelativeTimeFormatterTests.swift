import Foundation
import Testing

@testable import MaskinUI

@Suite("RelativeTimeFormatter") struct RelativeTimeFormatterTests {
	static let calendar: Calendar = {
		var c = Calendar(identifier: .gregorian)
		c.timeZone = TimeZone(secondsFromGMT: 0)!
		return c
	}()
	static let locale = Locale(identifier: "en_US")
	// Wed 2026-07-15 14:12:00 UTC
	static let now = calendar.date(from: DateComponents(year: 2026, month: 7, day: 15, hour: 14, minute: 12))!

	func relative(_ secondsAgo: Int) -> String {
		RelativeTimeFormatter.string(
			for: Self.now.addingTimeInterval(-Double(secondsAgo)), now: Self.now, style: .relative,
			calendar: Self.calendar, locale: Self.locale)
	}

	func compact(_ secondsAgo: Int, dayLimit: Int = 30) -> String {
		RelativeTimeFormatter.string(
			for: Self.now.addingTimeInterval(-Double(secondsAgo)), now: Self.now, style: .compact,
			compactDayLimit: dayLimit, calendar: Self.calendar, locale: Self.locale)
	}

	func short(_ secondsAgo: Int) -> String {
		RelativeTimeFormatter.string(
			for: Self.now.addingTimeInterval(-Double(secondsAgo)), now: Self.now, style: .short,
			calendar: Self.calendar, locale: Self.locale)
	}

	@Test func shortReadsLikeTheWebSearchRows() {
		#expect(short(10) == "now")
		#expect(short(20 * 60) == "20m")
		#expect(short(3600) == "1h")
		#expect(short(3 * 86_400) == "3d")
		#expect(short(6 * 86_400) == "6d")
		#expect(short(7 * 86_400) == "1w")
		#expect(short(14 * 86_400) == "2w")
		#expect(short(29 * 86_400) == "4w")
		#expect(short(30 * 86_400) == "Jun 15")
	}

	@Test func shortNeverMixesDaysAndADateInsideAMonth() {
		// 28 days was "28d" next to "Nov 26" on the phone; now it is "4w", and only a month or more is a date.
		#expect(short(28 * 86_400) == "4w")
		#expect(short(34 * 86_400) == "Jun 11")
	}

	@Test func dateFollowsTheLocale() {
		let day = Self.calendar.date(from: DateComponents(year: 2026, month: 11, day: 25, hour: 9))!
		#expect(RelativeTimeFormatter.date(day, calendar: Self.calendar, locale: Self.locale) == "Nov 25, 2026")
		#expect(
			RelativeTimeFormatter.date(day, calendar: Self.calendar, locale: Locale(identifier: "da_DK")) == "25. nov. 2026")
	}

	@Test func relativeBoundaries() {
		#expect(relative(0) == "now")
		#expect(relative(9) == "now")
		#expect(relative(10) == "10s ago")
		#expect(relative(59) == "59s ago")
		#expect(relative(60) == "1m ago")
		#expect(relative(3599) == "59m ago")
		#expect(relative(3600) == "1h ago")
		#expect(relative(86_399) == "23h ago")
		#expect(relative(86_400) == "1d ago")
		#expect(relative(29 * 86_400) == "29d ago")
		#expect(relative(30 * 86_400) == "Jun 15, 2026")
	}

	@Test func futureDatesReadAsNow() {
		#expect(relative(-30) == "now")
		#expect(compact(-30) == "now")
	}

	@Test func compactBoundaries() {
		#expect(compact(59) == "now")
		#expect(compact(60) == "1m")
		#expect(compact(3600) == "1h")
		#expect(compact(86_400) == "1d")
		#expect(compact(6 * 86_400, dayLimit: 7) == "6d")
		#expect(compact(7 * 86_400, dayLimit: 7) == "Jul 8")
		#expect(compact(30 * 86_400) == "Jun 15")
	}

	func clock(daysAgo: Int, hour: Int = 8, minute: Int = 44) -> String {
		var parts = DateComponents(year: 2026, month: 7, day: 15 - daysAgo, hour: hour, minute: minute)
		parts.timeZone = Self.calendar.timeZone
		return RelativeTimeFormatter.string(
			for: Self.calendar.date(from: parts)!, now: Self.now, style: .clock,
			calendar: Self.calendar, locale: Self.locale)
	}

	@Test func clockForm() {
		#expect(clock(daysAgo: 0) == "08:44")
		#expect(clock(daysAgo: 1) == "TUE 08:44")
		#expect(clock(daysAgo: 6) == "THU 08:44")
		#expect(clock(daysAgo: 7) == "JUL 8")
	}
}
