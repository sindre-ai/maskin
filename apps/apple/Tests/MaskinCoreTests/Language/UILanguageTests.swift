import Foundation
import Testing

@testable import MaskinCore

@Suite("UI language")
struct UILanguageTests {
	@Test("a Danish phone gives Danish, anything we have no text for gives English")
	func deviceRule() {
		#expect(UILanguage.fromDevice(["da-DK", "en-US"]) == .da)
		#expect(UILanguage.fromDevice(["sv-SE", "da-DK"]) == .da)
		#expect(UILanguage.fromDevice(["de-DE", "fr-FR"]) == .en)
		#expect(UILanguage.fromDevice([]) == .en)
		#expect(UILanguage.fromDevice(["DA_dk"]) == .da)
	}

	@Test("the saved choice wins over the phone")
	func savedWins() {
		#expect(UILanguage.resolve(saved: .english, preferred: ["da-DK"]) == .en)
		#expect(UILanguage.resolve(saved: .danish, preferred: ["en-US"]) == .da)
		#expect(UILanguage.resolve(saved: .device, preferred: ["da-DK"]) == .da)
	}

	@Test("the server value maps both ways, null is Device")
	func serverValue() {
		#expect(LanguageChoice(serverValue: "da") == .danish)
		#expect(LanguageChoice(serverValue: "en") == .english)
		#expect(LanguageChoice(serverValue: nil) == .device)
		#expect(LanguageChoice(serverValue: "de") == .device)
		#expect(LanguageChoice.device.serverValue == nil)
		#expect(LanguageChoice.danish.serverValue == "da")
	}

	@Test("Danish formats day first with a decimal comma")
	func danishFormats() {
		let locale = UILanguage.da.locale
		let number = 1234.5.formatted(.number.precision(.fractionLength(2)).locale(locale))
		#expect(number == "1.234,50")
		var calendar = Calendar(identifier: .gregorian)
		calendar.locale = locale
		calendar.timeZone = TimeZone(identifier: "UTC")!
		let date = Date(timeIntervalSince1970: 1_767_225_600 + 13 * 3600 + 5 * 60)  // 2026-01-01 13:05 UTC
		let text = date.formatted(
			Date.FormatStyle(date: .numeric, time: .shortened, locale: locale, calendar: calendar, timeZone: calendar.timeZone))
		#expect(text.contains("13.05") || text.contains("13:05"))
		#expect(text.hasPrefix("1.") || text.hasPrefix("01."))
	}
}

@MainActor
@Suite("UI language store")
struct UILanguageStoreTests {
	private func makeStore(_ phone: [String], name: String = UUID().uuidString) -> UILanguageStore {
		let defaults = UserDefaults(suiteName: name)!
		defaults.removePersistentDomain(forName: name)
		return UILanguageStore(defaults: defaults, preferred: { phone }, publishesGlobally: false)
	}

	@Test("Device is the default and follows the phone")
	func defaultsToDevice() {
		let store = makeStore(["da-DK"])
		#expect(store.choice == .device)
		#expect(store.language == .da)
	}

	@Test("a switch reports from and to, and a pick that changes nothing reports nothing")
	func switchReports() {
		let store = makeStore(["da-DK"])
		let change = store.setChoice(.english)
		#expect(change?.from == .da)
		#expect(change?.to == .en)
		#expect(store.setChoice(.english) == nil)
		// Danish picked on a Danish phone is the same language as Device: no switch.
		#expect(store.setChoice(.device)?.to == .da)
		#expect(store.setChoice(.danish) == nil)
	}

	@Test("the choice is kept for the next launch")
	func persisted() {
		let name = UUID().uuidString
		let first = makeStore(["en-US"], name: name)
		first.setChoice(.danish)
		let defaults = UserDefaults(suiteName: name)!
		let second = UILanguageStore(defaults: defaults, preferred: { ["en-US"] }, publishesGlobally: false)
		#expect(second.choice == .danish)
		#expect(second.language == .da)
		second.setChoice(.device)
		let third = UILanguageStore(defaults: defaults, preferred: { ["en-US"] }, publishesGlobally: false)
		#expect(third.choice == .device)
	}

	@Test("the phone language only matters while the choice is Device")
	func deviceChange() {
		final class Phone: @unchecked Sendable { var languages = ["en-US"] }
		let phone = Phone()
		let defaults = UserDefaults(suiteName: UUID().uuidString)!
		let store = UILanguageStore(
			defaults: defaults, preferred: { phone.languages }, publishesGlobally: false)
		phone.languages = ["da-DK"]
		#expect(store.deviceLanguageChanged()?.to == .da)
		store.setChoice(.english)
		phone.languages = ["en-US"]
		#expect(store.deviceLanguageChanged() == nil)
	}
}

@Suite("Wording lookup")
struct L10nTests {
	@Test("slots are filled into the whole sentence")
	func slots() {
		#expect(L10n.fill("{{count}} opgave i {{workspace}}", ["count": "1", "workspace": "Mesh"]) == "1 opgave i Mesh")
		#expect(L10n.fill("Gem", [:]) == "Gem")
	}

	@Test("with no catalog the key, which is the English text, comes back")
	func fallsBackToKey() {
		let empty = Bundle(for: BundleToken.self)
		#expect(L10n.string("Save", language: .da, bundle: empty) == "Save")
		#expect(L10n.string("tasks.count", language: .en, count: 1, bundle: empty) == "tasks.count_one")
		#expect(L10n.string("tasks.count", language: .en, count: 2, bundle: empty) == "tasks.count_other")
	}

	@Test("a Danish bundle gives Danish, with the plural form and slots")
	func danishBundle() throws {
		let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".bundle")
		let lproj = root.appendingPathComponent("da.lproj")
		try FileManager.default.createDirectory(at: lproj, withIntermediateDirectories: true)
		let strings = """
			"Save" = "Gem";
			"tasks.inWorkspace_one" = "{{count}} opgave i {{workspace}}";
			"tasks.inWorkspace_other" = "{{count}} opgaver i {{workspace}}";
			"""
		try strings.write(to: lproj.appendingPathComponent("Localizable.strings"), atomically: true, encoding: .utf8)
		let bundle = try #require(Bundle(path: root.path))
		#expect(L10n.string("Save", language: .da, bundle: bundle) == "Gem")
		#expect(L10n.string("Missing", language: .da, bundle: bundle) == "Missing")
		#expect(
			L10n.string("tasks.inWorkspace", language: .da, count: 1, slots: ["workspace": "Mesh"], bundle: bundle)
				== "1 opgave i Mesh")
		#expect(
			L10n.string("tasks.inWorkspace", language: .da, count: 3, slots: ["workspace": "Mesh"], bundle: bundle)
				== "3 opgaver i Mesh")
	}
}

private final class BundleToken {}
