import Testing

@testable import MaskinCore

@Suite("LiveCallStatus") struct LiveCallStatusTests {
	private func text(
		_ phase: LiveVoicePhase = .listening, muted: Bool = false, failure: String? = nil,
		notice: String? = nil, words: Bool = false, yourTurn: Bool = false
	) -> String {
		LiveCallStatus.text(
			phase: phase, isMuted: muted, failure: failure, notice: notice, leadName: "Relay", hasWords: words,
			yourTurn: yourTurn)
	}

	@Test func phasesRead() {
		#expect(text() == "Listening…")
		#expect(text(words: true) == "Hearing you…")
		#expect(text(.thinking) == "Working on it…")
		#expect(text(.speaking) == "Relay is speaking…")
		#expect(text(.speaking, yourTurn: true) == "Your turn…")
	}

	@Test func aFreshCallReadsListening() {
		#expect(text(RealtimeCallMachine().phase) == "Listening…")
	}

	@Test func mutedBeatsListeningButNoticesAndFailuresBeatMuted() {
		#expect(text(muted: true) == "Muted")
		#expect(text(muted: true, notice: "No connection") == "No connection")
		#expect(text(muted: true, failure: "Mic denied", notice: "x") == "Mic denied")
	}

	@Test func mutedNeverSaysListening() {
		for phase in [LiveVoicePhase.listening, .thinking, .speaking] where phase == .listening {
			#expect(!text(phase, muted: true, words: true).contains("Listening"))
		}
	}

	private func line(
		connected: Bool = true, hasConnected: Bool = true, muted: Bool = false, failure: String? = nil,
		notice: String? = nil
	) -> String? {
		LiveCallStatus.stateLine(
			isConnected: connected, hasConnected: hasConnected, isMuted: muted, failure: failure, notice: notice)
	}

	@Test func theFullScreenCallSaysNothingWhileItIsJustTalking() {
		#expect(line() == nil)
	}

	@Test func theFullScreenCallNamesMutedConnectingAndReconnecting() {
		#expect(line(muted: true) == "Muted")
		#expect(line(connected: false, hasConnected: false) == "Connecting…")
		#expect(line(connected: false, hasConnected: true) == "Reconnecting…")
		#expect(line(connected: false, hasConnected: true, muted: true) == "Reconnecting…")
	}

	@Test func anErrorOrNoteBeatsTheRest() {
		#expect(line(connected: false, muted: true, failure: "Voice is unavailable. Tap End and try again.") == "Voice is unavailable. Tap End and try again.")
		#expect(line(muted: true, notice: "No connection") == "No connection")
	}

	@Test func titleNamesTheKind() {
		#expect(LiveCallStatus.title(kind: .adHoc, leadName: "Relay") == "LIVE · with Relay")
		#expect(LiveCallStatus.title(kind: .dailyBriefing, leadName: "Relay") == "LIVE BRIEFING · with Relay")
	}
}
