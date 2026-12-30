import Foundation
import Testing

@testable import MaskinCore

@Suite("AnswerSources")
struct AnswerSourcesTests {
	private func block(
		version: Double = 1, items: [JSONValue]? = nil
	) -> JSONValue {
		.object([
			"sources": .object([
				"version": .number(version),
				"items": .array(items ?? [item("Tasks list, done in the last 7 days", "2026-12-05T20:16:00+01:00")]),
			])
		])
	}

	private func item(_ name: String, _ asOf: String) -> JSONValue {
		.object(["name": .string(name), "as_of": .string(asOf)])
	}

	private let copenhagen = TimeZone(identifier: "Europe/Copenhagen")!

	@Test("a saved block reads into names and times")
	func reads() throws {
		let sources = try #require(AnswerSources(metadata: block()))
		#expect(sources.items.map(\.name) == ["Tasks list, done in the last 7 days"])
		#expect(sources.footer(timeZone: copenhagen) == "Sources: Tasks list, done in the last 7 days · As of 5 Dec, 20:16")
	}

	@Test("the footer splits into the names a narrow phone may cut and the time that always stays")
	func parts() throws {
		let sources = try #require(AnswerSources(metadata: block()))
		#expect(sources.footerNames == "Sources: Tasks list, done in the last 7 days")
		#expect(sources.footerTime(timeZone: copenhagen) == " · As of 5 Dec, 20:16")
		#expect(sources.footerNames + sources.footerTime(timeZone: copenhagen) == sources.footer(timeZone: copenhagen))
	}

	@Test("the time is shown on the phone's clock, and fractions of a second are fine")
	func clock() throws {
		let utc = try #require(TimeZone(identifier: "UTC"))
		let sources = try #require(
			AnswerSources(metadata: block(items: [item("Bets list", "2026-12-05T20:16:00.250+01:00")])))
		#expect(sources.footer(timeZone: utc) == "Sources: Bets list · As of 5 Dec, 19:16")
	}

	@Test("two sources are separated by a semicolon and the oldest time stands for the answer")
	func several() throws {
		let sources = try #require(
			AnswerSources(
				metadata: block(items: [
					item("Tasks list, done in the last 7 days", "2026-12-05T20:16:00+01:00"),
					item("Bets list, active", "2026-12-05T19:00:00+01:00"),
				])))
		#expect(
			sources.footer(timeZone: copenhagen)
				== "Sources: Tasks list, done in the last 7 days; Bets list, active · As of 5 Dec, 19:00")
	}

	@Test("anything the server would not keep gives no sources, so nothing is drawn")
	func rejects() {
		#expect(AnswerSources(metadata: nil) == nil)
		#expect(AnswerSources(metadata: .object([:])) == nil)
		#expect(AnswerSources(metadata: block(version: 2)) == nil)
		#expect(AnswerSources(metadata: block(items: [])) == nil)
		#expect(AnswerSources(metadata: block(items: [item("", "2026-12-05T20:16:00Z")])) == nil)
		#expect(AnswerSources(metadata: block(items: [item("Tasks", "yesterday")])) == nil)
		#expect(AnswerSources(metadata: block(items: [item(String(repeating: "x", count: 121), "2026-12-05T20:16:00Z")])) == nil)
		let six = Array(repeating: item("Tasks", "2026-12-05T20:16:00Z"), count: 6)
		#expect(AnswerSources(metadata: block(items: six)) == nil)
		#expect(AnswerSources(metadata: .object(["sources": .string("x")])) == nil)
	}

	@Test("only an agent's message carries a footer")
	func agentOnly() {
		func message(_ author: ChatParticipant.Kind) -> ChatMessage {
			ChatMessage(
				id: "m1", serverID: 1, conversationID: "c", actorID: "a", actorName: "A", author: author,
				content: "21 tasks.", metadata: block())
		}
		#expect(message(.agent).answerSources != nil)
		#expect(message(.human).answerSources == nil)
	}

	// MARK: - The hidden line

	private let line = #"<!--sources {"version":1,"items":[{"name":"Tasks","as_of":"2026-12-05T20:16:00Z"}]}-->"#

	@Test("a streaming answer never shows its last sources line")
	func hidesLine() {
		#expect(AnswerSources.hidingSourcesLine(in: "21 tasks.\n\(line)") == "21 tasks.")
		#expect(AnswerSources.hidingSourcesLine(in: "21 tasks.\n\n  \(line)") == "21 tasks.")
		#expect(AnswerSources.hidingSourcesLine(in: line) == "")
		#expect(AnswerSources.hidingSourcesLine(in: "21 tasks.\n<!-- sources {}-->") == "21 tasks.")
	}

	@Test("a line that is only half typed is hidden too, so it never flashes")
	func hidesHalfTyped() {
		let cuts = ["<!", "<!--", "<!--sou", "<!--sources", "<!--sources {\"version\":1,\"it"]
		for cut in cuts {
			#expect(AnswerSources.hidingSourcesLine(in: "21 tasks.\n\(cut)") == "21 tasks.", "cut: \(cut)")
		}
	}

	@Test("text without the line, or with a mention in the middle, is left as it was")
	func leavesText() {
		#expect(AnswerSources.hidingSourcesLine(in: "Plain answer.") == "Plain answer.")
		#expect(AnswerSources.hidingSourcesLine(in: "") == "")
		#expect(AnswerSources.hidingSourcesLine(in: "Ends with a <") == "Ends with a <")
		let middle = "Use \(line) to cite.\nMore text."
		#expect(AnswerSources.hidingSourcesLine(in: middle) == middle)
		let notLast = "\(line)\nMore text after it."
		#expect(AnswerSources.hidingSourcesLine(in: notLast) == notLast)
		#expect(AnswerSources.hidingSourcesLine(in: "A.\n<!--sourcesX") == "A.\n<!--sourcesX")
	}

	@Test("times read with and without fractions, and a repeat read gives the same time")
	func readsBothTimeShapes() {
		for _ in 0..<3 {
			let plain = AnswerSources(metadata: block(items: [item("A", "2026-12-05T20:16:00+01:00")]))
			let fractional = AnswerSources(metadata: block(items: [item("A", "2026-12-05T19:16:00.250Z")]))
			#expect(plain?.items.first?.asOf == Date(timeIntervalSince1970: 1_796_498_160))
			#expect(fractional?.items.first?.asOf == Date(timeIntervalSince1970: 1_796_498_160.25))
		}
		#expect(AnswerSources(metadata: block(items: [item("A", "not a time")])) == nil)
	}
}
