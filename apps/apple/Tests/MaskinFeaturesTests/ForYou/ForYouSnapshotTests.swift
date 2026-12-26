import Foundation
import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI
import Testing

#if canImport(AppKit)
import AppKit
#elseif canImport(UIKit)
import UIKit
#endif

@testable import MaskinFeatures

private let now = Date()

private let decision = DecisionPrompt(
	title: "Is the onboarding bet worth running?",
	summary:
		"3 of 5 signups stall on step 2, costing about 40 activations a week. I have drafted the replacement copy and the migration.",
	ask: "This changes what every new customer sees first, so I will not ship it alone.",
	options: [
		DecisionOption(
			label: "7-day window",
			consequences: ["Ships with cycle 1 tomorrow", "Adds 18 support tickets in week one"],
			recommended: true),
		DecisionOption(
			label: "Hold", consequences: ["Nothing ships this cycle", "Keeps losing 40 activations a week"]),
	])

private let decisionCard = ForYouCard(
	id: "o1", objectTitle: "Onboarding redesign", objectType: "bet", status: "active",
	latestEventId: 12, latestActivityAt: now.addingTimeInterval(-3 * 86_400 - 600),
	mention: ForYouMention(eventId: 9, actorId: "forge", content: "ask", decision: decision))

private let threadCard = ForYouCard(
	id: "o2", objectTitle: "Pricing page", objectType: "task", status: "in_progress",
	latestEventId: 20, latestActivityAt: now.addingTimeInterval(-2 * 3600),
	mention: ForYouMention(
		eventId: 14, actorId: "forge",
		content:
			"The tiers are live on staging. Can you check the copy before Thursday?\n\nI changed **Team** from $29 to $39 per seat."))

private let irreversibleCard = ForYouCard(
	id: "o3", objectTitle: "Spring campaign", objectType: "bet", status: "active",
	latestEventId: 30, latestActivityAt: now.addingTimeInterval(-3600),
	mention: ForYouMention(
		eventId: 21, actorId: "forge", content: "ask",
		decision: DecisionPrompt(
			title: "Send the launch email to all customers?",
			summary: "The copy is approved and the list is segmented.",
			ask: "Once sent it reaches 4,200 people and can't be recalled.",
			options: [
				DecisionOption(
					label: "Send now", consequences: ["Reaches 4,200 customers today"], destructive: true),
				DecisionOption(label: "Send a test first", consequences: ["Goes to the team only"], recommended: true),
			])))

private func entry(
	_ card: ForYouCard, bucket: FeedBucket = .needs, record: DecisionRecord? = nil
) -> FeedEntry {
	FeedEntry(card: card, bucket: bucket, record: record)
}

@MainActor
private func cardView(
	_ entry: FeedEntry, expanded: Bool = true
) -> some View {
	DecisionCardView(entry: entry, sender: "Forge", expanded: expanded, now: now)
}

@MainActor
private func render<V: View>(_ view: V, width: CGFloat, dark: Bool, name: String) throws {
	let framed = view
		.frame(width: width)
		.background(MaskinSurface.grouped)
		.environment(\.colorScheme, dark ? .dark : .light)
	let renderer = ImageRenderer(content: framed)
	renderer.scale = 2
	guard let image = renderer.cgImage else {
		Issue.record("ImageRenderer produced no image for \(name)")
		return
	}
	guard let dir = ProcessInfo.processInfo.environment["FORYOU_SNAPSHOT_DIR"] else { return }
	try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
	let url = URL(fileURLWithPath: dir)
		.appendingPathComponent("\(name)-\(Int(width))-\(dark ? "dark" : "light").png")
	#if canImport(AppKit)
	try NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])?.write(to: url)
	#elseif canImport(UIKit)
	try UIImage(cgImage: image).pngData()?.write(to: url)
	#endif
}

@Suite("For You snapshots")
@MainActor
struct ForYouSnapshotTests {
	static let widths: [CGFloat] = [402, 820]

	private func page<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s7) { content() }
			.padding(MaskinSpace.s9)
	}

	@Test("open decision card renders", arguments: [false, true])
	func openDecision(dark: Bool) throws {
		for width in Self.widths {
			try render(
				page {
					cardView(entry(decisionCard))
				}, width: width, dark: dark, name: "decision-open")
		}
	}

	@Test("flat rows (v3) render folded, open, waiting and as an update", arguments: [false, true])
	func flatRows(dark: Bool) throws {
		for width in [402.0] as [CGFloat] {
			try render(
				VStack(spacing: 0) {
					DecisionCardView(entry: entry(decisionCard), sender: "Forge", expanded: false, style: .row, now: now)
					DecisionCardView(entry: entry(decisionCard), sender: "Forge", expanded: true, style: .row, now: now)
					DecisionCardView(
						entry: entry(decisionCard, bucket: .waiting), sender: "Forge", expanded: false, style: .row, now: now)
					DecisionCardView(
						entry: entry(threadCard, bucket: .fyi), sender: "Forge", expanded: false, style: .row, now: now)
				}
				.padding(.horizontal, MaskinSpace.s9),
				width: width, dark: dark, name: "flat-rows")
		}
	}

	/// The top of For you on a 6.1 inch phone (393 x 852) with the 35% line drawn across it, so the
	/// first decision can be measured. The real feed is a List, which ImageRenderer does not draw, so
	/// this stacks the same pieces in the same order: greeting, Needs you, decision rows, briefing.
	@Test("feed top at 6.1 inch with the 35% line", arguments: [false, true])
	func feedTop(dark: Bool) throws {
		let height: CGFloat = 852
		try render(
			ZStack(alignment: .top) {
				VStack(alignment: .leading, spacing: 0) {
					ForYouGreetingView(text: "Good evening, Sebastian")
					Text("Needs you")
						.font(MaskinTypeface.sans(MaskinFontSize.t24, weight: .bold, relativeTo: .title2))
						.foregroundStyle(MaskinColor.ink)
						.padding(.top, MaskinSpace.s14 + MaskinSpace.s4)
						.padding(.bottom, MaskinSpace.s3)
					DecisionCardView(entry: entry(decisionCard), sender: "Forge", expanded: false, style: .row, now: now)
					DecisionCardView(
						entry: entry(irreversibleCard), sender: "Forge", expanded: false, style: .row, now: now)
					Spacer(minLength: 0)
				}
				.padding(.horizontal, MaskinSpace.s9)
				Rectangle().fill(Color.red).frame(height: 1).offset(y: height * 0.35)
			}
			.frame(height: height, alignment: .top), width: 393, dark: dark, name: "feed-top-35")
	}

	@Test("irreversible option renders marked", arguments: [false, true])
	func irreversible(dark: Bool) throws {
		for width in Self.widths {
			try render(
				page { cardView(entry(irreversibleCard)) }, width: width, dark: dark, name: "irreversible")
		}
	}

	@Test("thread card with markdown body renders", arguments: [false, true])
	func thread(dark: Bool) throws {
		for width in Self.widths {
			try render(
				page { cardView(entry(threadCard, bucket: .fyi)) }, width: width, dark: dark,
				name: "thread")
		}
	}

	@Test("receipt states render", arguments: [false, true])
	func receipts(dark: Bool) throws {
		for width in Self.widths {
			try render(
				page {
					cardView(
						entry(
							decisionCard, bucket: .done,
							record: DecisionRecord(
								kind: .option("7-day window"), phase: .held(until: now.addingTimeInterval(5)))))
					cardView(
						entry(
							decisionCard, bucket: .done,
							record: DecisionRecord(kind: .option("Hold"), phase: .queued)))
					cardView(
						entry(
							decisionCard, bucket: .waiting,
							record: DecisionRecord(kind: .reply("Go ahead"), phase: .sent)))
					cardView(
						entry(
							threadCard, bucket: .done,
							record: DecisionRecord(kind: .dismissed, phase: .sent)))
				}, width: width, dark: dark, name: "receipts")
		}
	}

	@Test("a rejected decision shows the failure above its options again", arguments: [false, true])
	func failure(dark: Bool) throws {
		for width in Self.widths {
			try render(
				page {
					cardView(
						entry(
							decisionCard,
							record: DecisionRecord(kind: .option("Hold"), phase: .failed("The server rejected this (403)."))))
				}, width: width, dark: dark, name: "failure")
		}
	}

	@Test("list mode row renders", arguments: [false, true])
	func listRow(dark: Bool) throws {
		for width in Self.widths {
			try render(
				page {
					cardView(entry(decisionCard), expanded: false)
					cardView(entry(threadCard, bucket: .fyi), expanded: false)
				}, width: width, dark: dark, name: "list-row")
		}
	}

	@Test("empty state and offline banner render", arguments: [false, true])
	func emptyAndOffline(dark: Bool) throws {
		for width in Self.widths {
			try render(
				page {
					OfflineBanner(message: "You're offline. 2 changes will send when you reconnect.")
					CaughtUp()
				}, width: width, dark: dark, name: "empty-offline")
		}
	}

	@Test("quick questions and the Chief of Staff tile render", arguments: [false, true])
	func chiefPieces(dark: Bool) throws {
		for width in Self.widths {
			try render(
				page {
					HStack { ChiefOfStaffTile(); ChiefOfStaffTile(size: MaskinSpace.s14 + MaskinSpace.s3) }
					QuickQuestionChips(questions: ForYouQuickQuestions.chips(for: decisionCard)) { _ in }
				}, width: width, dark: dark, name: "chief-pieces")
		}
	}

	@Test("story cards render unseen and seen", arguments: [false, true])
	func storyCards(dark: Bool) throws {
		let card = StoryCard(
			id: "a", unit: "Market & Competitors", headline: "1 of 10 paying orgs, and at risk",
			updatedAt: nil, content: .briefing(headline: "h", script: "s"))
		for width in Self.widths {
			try render(
				page {
					HStack {
						StoryCardView(card: card, isSeen: false) {}
						StoryCardView(card: card, isSeen: true) {}
					}
				}, width: width, dark: dark, name: "story-cards")
		}
	}

	@Test("iPad briefing cards use the regular and sidebar metrics", arguments: [false, true])
	func ipadStoryCards(dark: Bool) throws {
		let card = StoryCard(
			id: "a", unit: "Daily", headline: "3 decisions wait on you",
			updatedAt: nil, content: .briefing(headline: "h", script: "s"))
		#expect(StoryCardMetrics.regular.width == 204)
		#expect(StoryCardMetrics.regularWithSidebar.width == 150)
		try render(
			page {
				HStack {
					StoryCardView(card: card, isSeen: false, metrics: .regular) {}
					StoryCardView(card: card, isSeen: true, metrics: .regularWithSidebar) {}
				}
			}, width: 1024, dark: dark, name: "ipad-story-cards")
	}

	@Test("two decision cards side by side on the iPad grid", arguments: [false, true])
	func ipadGrid(dark: Bool) throws {
		try render(
			HStack(alignment: .top, spacing: MaskinSpace.s12) {
				cardView(entry(decisionCard), expanded: false).frame(maxWidth: .infinity)
				cardView(entry(irreversibleCard), expanded: false).frame(maxWidth: .infinity)
			}
			.padding(MaskinSpace.s13 + MaskinSpace.s4),
			width: 1024, dark: dark, name: "ipad-grid")
	}
}

private let linkCard = ForYouCard(
	id: "o4", objectTitle: "Pricing page", objectType: "task", status: "in_progress",
	latestEventId: 40, latestActivityAt: now.addingTimeInterval(-2 * 3600),
	mention: ForYouMention(
		eventId: 33, actorId: "forge",
		content:
			"The tiers are live on staging.\n\nHere is the page:\n\n[Pricing page](https://maskin.io/7d1f0c52-0e0a-4f43-9c1e-aaaaaaaaaaaa/objects/55555555-2222-3333-4444-555555555555)\n\nCan you check the copy before Thursday?"))

extension ForYouSnapshotTests {
	/// A link alone on its line is a chip in a For You card, not a card inside the card.
	@Test("a link on its own line draws as a chip in the card", arguments: [false, true])
	func linkIsAChip(dark: Bool) throws {
		for width in Self.widths {
			try render(
				VStack(alignment: .leading, spacing: MaskinSpace.s7) { cardView(entry(linkCard, bucket: .fyi)) }
					.padding(MaskinSpace.s9)
					.environment(\.markdownInternalLinkInfo, { _ in
						MarkdownLinkInfo(symbol: "checklist", kindLabel: "Task", title: "Pricing page")
					})
					.environment(\.markdownStandaloneLink, { _, _ in .card(AnyView(Text("CARD").padding())) }),
				width: width, dark: dark, name: "link-chip")
		}
	}
}
