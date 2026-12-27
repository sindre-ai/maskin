import Foundation
import Testing

@testable import MaskinCore

@Suite("RedactedKeyMarker")
struct RedactedKeyMarkerTests {
	@Test func aMessageOfOnlyTheMarkerIsTheKeyRow() throws {
		let marker = SecretScanner.redactionMarker(for: "sk_live_" + String(repeating: "a", count: 24), name: "Stripe key")
		let found = try #require(RedactedKeyMarker.find(in: marker))
		#expect(found.name == "Stripe key")
		#expect(found.onlyMarker)
	}

	@Test func aHyphenatedProviderPrefixStillCounts() throws {
		let marker = SecretScanner.redactionMarker(for: "sk-proj-" + String(repeating: "a", count: 48), name: "API key")
		let found = try #require(RedactedKeyMarker.find(in: marker))
		#expect(found.name == "API key")
		#expect(found.onlyMarker)
	}

	@Test func aMarkerWithoutAPrefixAndSurroundingSpacesStillCounts() throws {
		let found = try #require(RedactedKeyMarker.find(in: "  [REDACTED · vaulted as Deploy token]\n"))
		#expect(found.name == "Deploy token")
		#expect(found.onlyMarker)
	}

	@Test func theEnvVariableSuffixIsNotPartOfTheName() throws {
		let found = try #require(RedactedKeyMarker.find(in: "[REDACTED · vaulted as Stripe key · env STRIPE_KEY]"))
		#expect(found.name == "Stripe key")
	}

	@Test func aMessageWithWordsAroundTheMarkerKeepsItsWords() throws {
		let found = try #require(RedactedKeyMarker.find(in: "use [REDACTED · vaulted as Stripe key] now"))
		#expect(found.name == "Stripe key")
		#expect(!found.onlyMarker)
	}

	@Test func ordinaryTextHasNoMarker() {
		#expect(RedactedKeyMarker.find(in: "please redact the key") == nil)
		#expect(RedactedKeyMarker.find(in: "[REDACTED]") == nil)
		#expect(RedactedKeyMarker.find(in: "") == nil)
	}

	@Test func theSharedPatternCompiles() {
		// The regex is compiled once into a static; a typo in the pattern would silently turn every message into "no key".
		#expect(RedactedKeyMarker.regex != nil)
	}

	@Test func manyReadsGiveTheSameAnswer() throws {
		let marker = SecretScanner.redactionMarker(for: "sk_live_" + String(repeating: "a", count: 24), name: "Stripe key")
		for _ in 0..<200 {
			let found = try #require(RedactedKeyMarker.find(in: marker))
			#expect(found.name == "Stripe key")
			#expect(found.onlyMarker)
			#expect(RedactedKeyMarker.find(in: "no key here") == nil)
		}
	}

	@Test func aLongMessageWithNoMarkerIsNotAKeyRow() {
		let long = String(repeating: "plain words and numbers 12345 ", count: 4_000)
		#expect(RedactedKeyMarker.find(in: long) == nil)
	}
}
