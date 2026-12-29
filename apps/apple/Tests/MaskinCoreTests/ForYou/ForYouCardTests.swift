import Foundation
import Testing

@testable import MaskinCore

struct ForYouCardTests {
	private func card(content: String?, decision: DecisionPrompt? = nil, title: String? = "Onboarding bet")
		-> ForYouCard
	{
		ForYouCard(
			id: "o1", objectTitle: title,
			mention: content.map { ForYouMention(eventId: 5, content: $0, decision: decision) })
	}

	@Test func decisionTitleLeadsAndOptionsAreTheAgentsOwn() {
		let d = DecisionPrompt(
			title: "Is the bet worth running?", summary: "3 of 5 stall.", ask: "I will not ship alone.",
			options: [
				DecisionOption(label: "Hold", consequences: ["Nothing ships"]),
				DecisionOption(label: "7-day window", consequences: ["Ships tomorrow"], recommended: true),
			])
		let c = card(content: "see below", decision: d)
		#expect(c.kind == .decision)
		#expect(c.headline == "Is the bet worth running?")
		#expect(c.body == "")
		#expect(c.decision?.recommended?.label == "7-day window")
		#expect(c.contextTitle == "Onboarding bet")
	}

	@Test func theQuestionLineIsTheAskOrTitleOnlyWhenItIsAQuestion() {
		func prompt(title: String, ask: String) -> DecisionPrompt {
			DecisionPrompt(title: title, summary: "s", ask: ask, options: [DecisionOption(label: "Go")])
		}
		#expect(prompt(title: "Send Alan the room request?", ask: "").question == "Send Alan the room request?")
		#expect(prompt(title: "t?", ask: " Ship Friday? ").question == "Ship Friday?")
		// The ask that explains why it came to the person is not the question: the title is.
		#expect(prompt(title: "Send Alan the room request?", ask: "I will not send this alone.").question
			== "Send Alan the room request?")
		#expect(prompt(title: "Room request", ask: "I will not send this alone.").question == nil)
	}

	@Test func aFoldedRowReadsWithoutATap() {
		let prompt = DecisionPrompt(
			title: "Send these 10 notes today?", summary: "  Ten drafts are saved.  ", ask: "",
			options: [
				DecisionOption(label: "Edit first"),
				DecisionOption(label: " Send all ", consequences: ["", "Ten notes go out today."], recommended: true),
			])
		#expect(prompt.summaryText == "Ten drafts are saved.")
		#expect(prompt.suggestedLine == "Suggested: Send all")
		#expect(prompt.suggestedConsequence == "Ten notes go out today.")
		let bare = DecisionPrompt(title: "t", summary: "  ", ask: "", options: [DecisionOption(label: "Go")])
		#expect(bare.summaryText == nil)
		#expect(bare.suggestedLine == nil)
		#expect(bare.suggestedConsequence == nil)
	}

	@Test func aCardCachedBeforeRankingExistedStillDecodes() throws {
		let json = #"{"id":"o1","entityType":"object","unreadCount":1}"#
		let c = try JSONDecoder().decode(ForYouCard.self, from: Data(json.utf8))
		#expect(c.rank == nil)
	}

	@Test func plainMentionTakesItsFirstSentenceAsHeadline() {
		let c = card(content: "Can you check the pricing page? I changed the tiers yesterday.")
		#expect(c.kind == .thread)
		#expect(c.headline == "Can you check the pricing page?")
		#expect(c.body == "I changed the tiers yesterday.")
	}

	@Test func markdownScaffoldingIsSkipped() {
		let c = card(content: "## Heads up\nThe export failed twice.")
		#expect(c.headline == "Heads up")
		#expect(c.body == "The export failed twice.")
	}

	@Test func overlongOpeningIsCappedAndKeptWholeInTheBody() {
		let long = "one two three four five six seven eight nine ten eleven twelve"
		let c = card(content: long)
		#expect(c.headline == "one two three four five six seven eight nine…")
		#expect(c.body == long)
	}

	@Test func fallsBackToObjectTitleWhenThereIsNoMention() {
		let c = card(content: nil)
		#expect(c.headline == "Onboarding bet")
		#expect(c.contextTitle == nil)  // not printed twice
		#expect(card(content: nil, title: nil).headline == "Untitled")
	}

	@Test func heldNoteSaysNothingUntilADayHasPassed() {
		let now = Date()
		#expect(ForYouFormat.heldNote(since: now.addingTimeInterval(-3600), now: now) == nil)
		#expect(ForYouFormat.heldNote(since: now.addingTimeInterval(-3 * 86_400), now: now) == "held 3d")
		#expect(ForYouFormat.heldNote(since: now.addingTimeInterval(-9 * 86_400), now: now) == "held 7d+")
	}

	@Test func waitingNoteSaysNothingUntilTwoDaysHavePassed() {
		let now = Date()
		#expect(ForYouFormat.waitingNote(since: now.addingTimeInterval(-3600), now: now) == nil)
		#expect(ForYouFormat.waitingNote(since: now.addingTimeInterval(-86_400), now: now) == nil)
		#expect(ForYouFormat.waitingNote(since: now.addingTimeInterval(-2 * 86_400), now: now) == "Asked 2 days ago")
		#expect(ForYouFormat.waitingNote(since: now.addingTimeInterval(-3 * 86_400), now: now) == "Asked 3 days ago")
		#expect(ForYouFormat.waitingNote(since: now.addingTimeInterval(-9 * 86_400), now: now) == "Asked over a week ago")
	}
}
