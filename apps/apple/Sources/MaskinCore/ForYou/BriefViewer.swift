import Foundation

/// The ordered slides of the full-screen brief viewer. A slide is a story card: a loop's HTML
/// page, or the daily briefing as text. Pure, so the order is tested without a view.
public struct BriefSequence: Equatable, Sendable, Identifiable {
	public let slides: [StoryCard]
	/// The slide the reader tapped.
	public let startIndex: Int

	/// The tapped card's own id: the presentation is keyed by it, so one open viewer is one value.
	public var id: String { slides.indices.contains(startIndex) ? slides[startIndex].id : "" }

	public init(slides: [StoryCard], startIndex: Int) {
		self.slides = slides
		self.startIndex = slides.isEmpty ? 0 : min(max(startIndex, 0), slides.count - 1)
	}

	/// The daily briefing first, then each loop's pages together (loops in the order their newest
	/// page appears, pages newest first), so a loop's pages read as its brief. Opens on `opening`.
	public static func make(cards: [StoryCard], opening: StoryCard) -> BriefSequence {
		var all = cards
		if !all.contains(where: { $0.id == opening.id }) { all.insert(opening, at: 0) }
		let briefing = all.filter { $0.loopID == nil }
		var loopOrder: [String] = []
		for card in all {
			if let loop = card.loopID, !loopOrder.contains(loop) { loopOrder.append(loop) }
		}
		let grouped = loopOrder.flatMap { loop in all.filter { $0.loopID == loop } }
		let slides = briefing + grouped
		return BriefSequence(slides: slides, startIndex: slides.firstIndex { $0.id == opening.id } ?? 0)
	}

	/// How long a slide stays before the viewer moves on by itself: a text slide by its length,
	/// a page a fixed while (it is read, not skimmed).
	public static func duration(of card: StoryCard) -> TimeInterval {
		switch card.content {
		case .page: return 12
		case .briefing(let headline, let script):
			let words = (headline + " " + script).split(whereSeparator: \.isWhitespace).count
			return min(max(Double(words) / 3.0, 6), 24)
		}
	}

	/// The title and body of a briefing slide. The server's headline is the script's first sentence
	/// cut to 140 characters (with "…"), and the script is the whole text, so showing both reads the
	/// opening twice with the first copy chopped. When the headline is that opening, the title becomes
	/// the whole first sentence and the body is what follows it.
	public static func briefingText(headline: String, script: String) -> (title: String, body: String) {
		let head = headline.trimmingCharacters(in: .whitespacesAndNewlines)
		let text = script.trimmingCharacters(in: .whitespacesAndNewlines)
		let stem = head.hasSuffix("\u{2026}") ? String(head.dropLast()) : head
		guard !stem.isEmpty, text.hasPrefix(stem) else { return (headline, script) }
		guard let gap = text.range(of: #"(?<=[.!?])\s+"#, options: .regularExpression) else { return (text, "") }
		return (String(text[..<gap.lowerBound]), String(text[gap.upperBound...]))
	}

	/// The pages worth fetching while the reader is on `index`: the next `ahead` slides that are
	/// pages (the briefing is text and needs nothing), so reaching one shows it at once.
	public func pagesToPrefetch(after index: Int, ahead: Int = 2) -> [LoopOutput] {
		guard index >= -1, ahead > 0 else { return [] }
		return slides.dropFirst(index + 1).prefix(ahead).compactMap { card in
			if case .page(let output) = card.content { output } else { nil }
		}
	}
}

/// Where the viewer is: which slide, how far through it, and whether it is held. Time comes in
/// as `tick(_:)` so the whole state machine is tested without a clock.
public struct BriefPlayback: Equatable, Sendable {
	public let durations: [TimeInterval]
	public private(set) var index: Int
	/// 0...1 through the current slide.
	public private(set) var progress: Double = 0
	/// A finger is holding the slide.
	public private(set) var isHeld = false
	/// The slide is still loading: the clock waits for it.
	public private(set) var isWaiting = false
	/// Set when the last slide ends or the reader moves past it.
	public private(set) var isFinished = false
	/// Off with Reduce Motion or VoiceOver: slides then change only when the reader asks.
	public var autoAdvances: Bool
	/// How many cards the current slide holds when it is a deck. A tap forward steps through them
	/// before moving to the next slide, like tapping through one story in Instagram.
	public private(set) var steps = 1
	/// Back from the first card of a deck lands on the previous slide. Its card count is only known
	/// once its page has loaded, so the move to its last card waits for `setSteps`.
	private var landsOnLastCard = false
	public static let secondsPerStep: TimeInterval = 7

	public init(durations: [TimeInterval], startIndex: Int = 0, autoAdvances: Bool = true) {
		self.durations = durations.map { max($0, 1) }
		self.index = durations.isEmpty ? 0 : min(max(startIndex, 0), durations.count - 1)
		self.autoAdvances = autoAdvances
	}

	public var count: Int { durations.count }

	/// The card within the current slide, 0-based; always 0 for a slide that is not a deck.
	public var step: Int { min(Int(progress * Double(steps) + 1e-9), steps - 1) }

	/// How long the current slide stays: a deck by its cards, anything else by its fixed time.
	public var currentDuration: TimeInterval {
		guard durations.indices.contains(index) else { return 1 }
		return steps > 1 ? Double(steps) * Self.secondsPerStep : durations[index]
	}

	/// The current slide turned out to be a deck of `count` cards. Called once its page has loaded.
	/// When the reader came back into it from the next slide, it opens on its last card.
	public mutating func setSteps(_ count: Int) {
		steps = max(count, 1)
		if landsOnLastCard, steps > 1 { progress = Double(steps - 1) / Double(steps) }
		landsOnLastCard = false
	}
	public var isPlaying: Bool { autoAdvances && !isHeld && !isWaiting && !isFinished && count > 0 }

	/// 0...1 for segment `segment`: full before the current slide, empty after it. With no
	/// auto-advance the current segment shows full, since it has no clock to fill.
	public func fill(ofSegment segment: Int) -> Double {
		if segment < index { return 1 }
		if segment > index { return 0 }
		return autoAdvances ? progress : 1
	}

	public mutating func tick(_ seconds: TimeInterval) {
		guard isPlaying, seconds > 0 else { return }
		progress += seconds / currentDuration
		if progress >= 1 { next() }
	}

	/// Next card of a deck, then the next slide; past the last one the viewer is finished.
	public mutating func next() {
		guard count > 0 else { return }
		landsOnLastCard = false
		if step < steps - 1 {
			progress = Double(step + 1) / Double(steps)
			return
		}
		if index >= count - 1 {
			progress = 1
			isFinished = true
		} else {
			index += 1
			progress = 0
			steps = 1
		}
	}

	/// Previous card of a deck, then the last card of the previous slide; on the first one it
	/// restarts that slide.
	public mutating func previous() {
		guard count > 0 else { return }
		isFinished = false
		if step > 0 {
			progress = Double(step - 1) / Double(steps)
			return
		}
		if index > 0 {
			steps = 1
			landsOnLastCard = true
		}
		index = max(index - 1, 0)
		progress = 0
	}

	public mutating func hold() { isHeld = true }
	public mutating func release() { isHeld = false }
	public mutating func setWaiting(_ waiting: Bool) { isWaiting = waiting }

	/// "Slide 2 of 5", for VoiceOver.
	public var position: String { L10n.tr("Slide {{index}} of {{count}}", ["index": String(index + 1), "count": String(count)]) }
}
