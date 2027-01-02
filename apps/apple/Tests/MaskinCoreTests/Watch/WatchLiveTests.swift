import Foundation
import Testing

@testable import MaskinCore

@MainActor
private func makeSession(muted: Bool = false) -> (WatchLiveSession, WatchListeningStore, WatchConversationStore) {
	let listening = WatchListeningStore(
		transcriber: nil, settle: WatchLive.silenceBeforeSend, maxDuration: WatchLive.longestTurn,
		makeMicrophone: { fatalError("no microphone in this test") })
	let conversation = WatchConversationStore(timeout: .milliseconds(50), pollEvery: .milliseconds(10)) {
		throw WatchConversationStore.SignedOut()
	}
	return (WatchLiveSession(listening: listening, conversation: conversation, isMuted: { muted }), listening, conversation)
}

private func answer(_ id: String, _ text: String) -> ChatMessage {
	ChatMessage(
		id: id, serverID: 7, conversationID: "c", actorID: "agent", actorName: "Developer", author: .agent,
		kind: "message", content: text)
}

@MainActor
struct WatchLiveTests {
	@Test("Live ships switched off, with the assumed turn limits named in one place")
	func shipsOff() {
		#expect(!WatchLive.isOn)
		#expect(WatchLive.silenceBeforeSend == .milliseconds(1500))
		#expect(WatchLive.longestTurn == .seconds(20))
	}

	@Test("what was heard is asked as a spoken question, and the turn waits for the answer")
	func heardIsAsked() async {
		let (live, listening, conversation) = makeSession()
		live.start()
		listening.deliver("What is blocked?")
		#expect(live.state == .thinking)
		#expect(live.heard == "What is blocked?")
		#expect(conversation.askedBySpeech)
	}

	@Test("the newest answer Live took in is named, so the answer screen under it stays quiet for it")
	func remembersLastAnswer() {
		let (live, listening, _) = makeSession()
		live.start()
		#expect(live.lastAnswerID == nil)
		listening.deliver("Question")
		live.conversationChanged(phase: .answered, answer: answer("a1", "Here."), waitingToSend: false)
		#expect(live.lastAnswerID == "a1")
		// Paused: the answer lands in the chat, Live says nothing aloud, and still owns it.
		live.wristDown()
		live.conversationChanged(phase: .answered, answer: answer("a2", "Later."), waitingToSend: false)
		#expect(live.lastAnswerID == "a2")
	}

	@Test("an answer is spoken, and when the speech ends the microphone reopens by itself")
	func answerThenReopen() {
		let (live, listening, _) = makeSession()
		live.start()
		listening.deliver("Question")
		live.conversationChanged(phase: .answered, answer: answer("a1", "PR is up. Review it."), waitingToSend: false)
		#expect(live.state == .speaking)
		#expect(live.answerText == "PR is up. Review it.")
		#expect(live.spokenText == "PR is up. Review it.")
		#expect(live.turns == 1)
		live.speechEnded()
		#expect(live.state == .listening)
	}

	@Test("Stop skips the rest of the answer and reopens the microphone")
	func stopReopens() {
		let (live, listening, _) = makeSession()
		live.start()
		listening.deliver("Question")
		live.conversationChanged(phase: .answered, answer: answer("a1", "Long answer"), waitingToSend: false)
		live.skip()
		#expect(live.state == .listening)
	}

	@Test("a muted watch shows the answer as text and waits for Tap to talk")
	func muted() {
		let (live, listening, _) = makeSession(muted: true)
		live.start()
		listening.deliver("Question")
		live.conversationChanged(phase: .answered, answer: answer("a1", "Done."), waitingToSend: false)
		#expect(live.state == .mutedText)
		live.speechEnded()
		#expect(live.state == .mutedText)
		live.tapToTalk()
		#expect(live.state == .listening)
	}

	@Test("a turn that heard nothing stops the microphone and waits for Tap to talk")
	func didntHear() {
		let (live, _, _) = makeSession()
		live.start()
		live.listeningChanged(.tapToTalk(.noSpeech))
		#expect(live.state == .didntHear)
		live.tapToTalk()
		#expect(live.state == .listening)
	}

	@Test("a line that drops says Can't reach Maskin, and Try again starts a new turn")
	func noSignal() {
		let (live, _, _) = makeSession()
		live.start()
		live.listeningChanged(.tapToTalk(.weakSignal))
		#expect(live.state == .noSignal)
		live.tapToTalk()
		#expect(live.state == .listening)
	}

	@Test("a question waiting to go out says Still sending, then the answer arrives")
	func weakSignal() {
		let (live, listening, _) = makeSession()
		live.start()
		listening.deliver("Question")
		live.conversationChanged(phase: .thinking, answer: nil, waitingToSend: true)
		#expect(live.state == .weakSignal)
		live.conversationChanged(phase: .answered, answer: answer("a1", "Here."), waitingToSend: false)
		#expect(live.state == .speaking)
	}

	@Test("a failed request says Can't reach Maskin")
	func failed() {
		let (live, listening, _) = makeSession()
		live.start()
		listening.deliver("Question")
		live.conversationChanged(phase: .failed("Can't reach Maskin."), answer: nil, waitingToSend: false)
		#expect(live.state == .noSignal)
	}

	@Test("wrist down pauses, nothing restarts by itself, and Tap to resume reopens the microphone")
	func wristDown() {
		let (live, listening, _) = makeSession()
		live.start()
		live.wristDown()
		#expect(live.state == .paused(.wristDown))
		live.speechEnded()
		live.tapToTalk()
		live.listeningChanged(.tapToTalk(.noSpeech))
		#expect(live.state == .paused(.wristDown))
		live.resume()
		#expect(live.state == .listening)
		_ = listening
	}

	@Test("Apple ending the audio pauses with its own reason")
	func audioStopped() {
		let (live, _, _) = makeSession()
		live.start()
		live.audioStopped()
		#expect(live.state == .paused(.audioStopped))
	}

	@Test("an answer that lands while paused is kept but not spoken")
	func answerWhilePaused() {
		let (live, listening, _) = makeSession()
		live.start()
		listening.deliver("Question")
		live.wristDown()
		live.conversationChanged(phase: .answered, answer: answer("a1", "Late answer."), waitingToSend: false)
		#expect(live.state == .paused(.wristDown))
		#expect(live.answerText == "Late answer.")
	}

	@Test("End stops everything, and nothing brings it back")
	func end() {
		let (live, _, _) = makeSession()
		live.start()
		live.end()
		#expect(live.state == .ended)
		live.resume()
		live.wristDown()
		live.speechEnded()
		#expect(live.state == .ended)
	}
}
