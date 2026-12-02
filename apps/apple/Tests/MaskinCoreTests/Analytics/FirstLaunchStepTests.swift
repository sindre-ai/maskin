import Foundation
import Testing

@testable import MaskinCore

final class FirstLaunchClock: @unchecked Sendable {
	private let lock = NSLock()
	private var time: Date
	init(_ start: Date) { time = start }
	func advance(_ seconds: TimeInterval) { lock.withLock { time = time.addingTimeInterval(seconds) } }
	func now() -> Date { lock.withLock { time } }
}

@MainActor
@Suite("Analytics: first-launch steps")
struct FirstLaunchStepTests {
	private func make(
		storage: InMemoryAnalyticsStorage = InMemoryAnalyticsStorage(),
		clock: FirstLaunchClock = FirstLaunchClock(Date(timeIntervalSince1970: 1_800_000_000)),
		signedIn: Bool = true, consent: AnalyticsConsent = .granted
	) -> (Analytics, CapturingSink) {
		storage.set(consent.rawValue, for: Analytics.consentKey)
		let sink = CapturingSink()
		let analytics = Analytics()
		analytics.configure(sink: sink, storage: storage, clock: { clock.now() })
		if signedIn { analytics.sessionChanged(actorId: "actor-1", workspaceId: "ws-1") }
		return (analytics, sink)
	}

	private func steps(_ sink: CapturingSink) -> [CapturingSink.Event] { sink.named("flow_step") }

	@Test("each step is a flow_step on iphone_first_launch with the person's id as the flow id")
	func shape() {
		let (analytics, sink) = make()
		analytics.firstLaunch(.chatSent)
		let props = steps(sink).first?.properties
		#expect(props?["flow"] == "iphone_first_launch")
		#expect(props?["step"] == "chat_sent")
		#expect(props?["flow_id"] == "actor-1")
		#expect(props?["duration_ms"] == nil)
	}

	@Test("every step passes the allowlist with all its properties")
	func allStepsPass() {
		let rig = AnalyticsRig()
		for step in FirstLaunchStep.allCases { rig.analytics.firstLaunch(step) }
		let queued = rig.queued.filter { $0.name == "flow_step" }
		#expect(queued.count == FirstLaunchStep.allCases.count)
		let names = queued.compactMap { event -> String? in
			if case .string(let name) = event.properties["step"] { return name }
			return nil
		}
		#expect(Set(names) == Set(FirstLaunchStep.allCases.map(\.rawValue)))
		#expect(queued.allSatisfy { $0.properties["flow"] == "iphone_first_launch" && $0.properties["flow_id"] == "actor-1" })
		#expect(queued.dropFirst().allSatisfy { $0.properties["duration_ms"] != nil })
	}

	@Test("a step goes out once per person, even across launches")
	func oncePerPerson() {
		let storage = InMemoryAnalyticsStorage()
		let (first, firstSink) = make(storage: storage)
		first.firstLaunch(.replyReceived)
		first.firstLaunch(.replyReceived)
		#expect(steps(firstSink).count == 1)
		let (second, secondSink) = make(storage: storage)
		second.firstLaunch(.replyReceived)
		#expect(steps(secondSink).isEmpty)
		second.sessionChanged(actorId: "actor-2", workspaceId: "ws-1")
		second.firstLaunch(.replyReceived)
		// The new person gets their own step.
		#expect(steps(secondSink).count == 1)
		#expect(steps(secondSink).last?.properties["flow_id"] == "actor-2")
	}

	@Test("duration_ms is the time since the person's previous step, and absent on the first")
	func duration() {
		let clock = FirstLaunchClock(Date(timeIntervalSince1970: 1_800_000_000))
		let (analytics, sink) = make(clock: clock)
		analytics.firstLaunch(.firstContent)
		clock.advance(12.5)
		analytics.firstLaunch(.pushPermissionShown)
		let events = steps(sink)
		#expect(events[0].properties["duration_ms"] == nil)
		#expect(events[1].properties["duration_ms"] == 12_500)
	}

	@Test("nothing goes out, or is used up, until the person agrees and is signed in")
	func offAndSignedOut() {
		let (signedOut, signedOutSink) = make(signedIn: false)
		signedOut.firstLaunch(.computerViewOpened)
		#expect(signedOutSink.events.isEmpty)
		signedOut.sessionChanged(actorId: "actor-1", workspaceId: "ws-1")
		signedOut.firstLaunch(.computerViewOpened)
		#expect(steps(signedOutSink).count == 1)

		let (undecided, undecidedSink) = make(consent: .undecided)
		undecided.firstLaunch(.chatSent)
		#expect(undecidedSink.events.isEmpty)
		undecided.setConsent(true)
		undecided.firstLaunch(.chatSent)
		#expect(steps(undecidedSink).count == 1)
	}

	@Test("the step names are in the shared list the server checks")
	func matchesSharedList() throws {
		let repoRoot = URL(fileURLWithPath: #filePath)
			.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
			.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
		let file = repoRoot.appendingPathComponent("packages/shared/src/analytics-flows.ts")
		let source = try String(contentsOf: file, encoding: .utf8)
		let start = try #require(source.range(of: "iphone_first_launch: ["))
		let rest = source[start.upperBound...]
		let block = rest.prefix(upTo: try #require(rest.range(of: "],")).lowerBound)
		for step in FirstLaunchStep.allCases {
			#expect(block.contains("'\(step.rawValue)'"), "\(step.rawValue) is not in the shared list")
		}
	}
}
