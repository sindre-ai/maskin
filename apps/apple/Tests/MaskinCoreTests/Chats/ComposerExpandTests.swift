import Foundation
import Testing

@testable import MaskinCore

@MainActor
private final class RecordingSink: AnalyticsSink {
	var events: [(name: String, properties: AnalyticsProperties)] = []
	func start() {}
	func identify(_ distinctId: String) {}
	func group(type: String, key: String) {}
	func capture(_ event: String, properties: AnalyticsProperties) { events.append((event, properties)) }
	func reset() {}
	func stop() {}
}

@Suite("Composer expand rule")
struct ComposerExpandTests {
	private let cap = 120.0

	@Test("long text shows the control whatever the field height")
	func longText() {
		#expect(ComposerExpand.shows(characterCount: 600, fieldHeight: 24, capHeight: cap))
		#expect(ComposerExpand.shows(characterCount: 8_400, fieldHeight: 0, capHeight: 0))
	}

	@Test("the field at its six-line cap shows it, even for a short run of many lines")
	func atLineCap() {
		// About 170 characters fill six lines on a phone: length alone would miss this.
		#expect(ComposerExpand.shows(characterCount: 170, fieldHeight: cap, capHeight: cap))
		#expect(ComposerExpand.shows(characterCount: 170, fieldHeight: cap - 1, capHeight: cap), "within a rounding step")
	}

	@Test("short text in a field that is still growing hides it")
	func shortText() {
		#expect(!ComposerExpand.shows(characterCount: 599, fieldHeight: 24, capHeight: cap))
		#expect(!ComposerExpand.shows(characterCount: 0, fieldHeight: 24, capHeight: cap))
		#expect(!ComposerExpand.shows(characterCount: 100, fieldHeight: cap * 4 / 5, capHeight: cap), "five lines is not the cap")
	}

	@Test("a field that has not been measured never counts as full")
	func unmeasured() {
		#expect(!ComposerExpand.shows(characterCount: 10, fieldHeight: 0, capHeight: 0))
		#expect(!ComposerExpand.shows(characterCount: 10, fieldHeight: 40, capHeight: 0))
		#expect(!ComposerExpand.shows(characterCount: 10, fieldHeight: 0, capHeight: cap))
	}

	@MainActor
	@Test("the view opens at the start of the text, and the draft is the same text")
	func caretAtStart() {
		let model = ChatComposerModel(uploader: nil, selfActorID: "me")
		model.text = String(repeating: "a long paragraph ", count: 100)
		let before = model.text
		model.moveCaretToStart()
		#expect(model.selection == 0..<0)
		#expect(model.selectionRequest?.range == 0..<0)
		#expect(model.text == before, "moving the caret never edits the draft")
	}

	@MainActor
	@Test("opening and sending from the view send the platform and the length, never the text")
	func events() {
		let sink = RecordingSink()
		let analytics = Analytics()
		analytics.configure(sink: sink, storage: InMemoryAnalyticsStorage())
		analytics.sessionChanged(actorId: "actor-1", workspaceId: "ws-1")
		analytics.setConsent(true)
		sink.events.removeAll()

		analytics.composerExpanded(characterCount: 8_400)
		analytics.composerExpandedSend(characterCount: 8_412)

		#expect(sink.events.map(\.name) == ["composer_expanded", "composer_expanded_send"])
		#expect(sink.events[0].properties["platform"] == "ios")
		#expect(sink.events[0].properties["character_count"] == 8_400)
		#expect(sink.events[1].properties["character_count"] == 8_412)
		for event in sink.events {
			let allowed = AnalyticsAllowlist.events[event.name] ?? [:]
			let own = event.properties.keys.filter { allowed[$0] != nil }
			#expect(Set(own) == ["platform", "character_count"])
		}
	}
}
