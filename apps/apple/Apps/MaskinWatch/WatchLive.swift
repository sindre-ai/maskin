import AVFoundation
import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Everything one Live conversation is made of: the turn rules, the listening store that hears each
/// turn, and the chat it talks in.
struct WatchLiveRun {
	let session: WatchLiveSession
	let listening: WatchListeningStore
	let conversation: WatchConversationStore
}

/// Live mode: talk turn by turn. Every state shows the LIVE chip and End. The turn rules live in
/// `WatchLiveSession`; this screen forwards what happens (listening and conversation changes, speech
/// ending, the wrist going down, Apple ending the audio) and draws the state.
struct WatchLiveScreen: View {
	let run: WatchLiveRun
	@State private var speaker: BriefingSpeaker
	@Environment(\.dismiss) private var dismiss
	@Environment(\.scenePhase) private var scenePhase
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	@State private var pulsing = false
	/// When the answer being read began to sound, for the spoken and stopped events.
	@State private var speechStartedAt: Date?

	init(run: WatchLiveRun) {
		self.run = run
		_speaker = State(initialValue: BriefingSpeaker(title: run.conversation.agentName))
	}

	private var live: WatchLiveSession { run.session }

	var body: some View {
		ScrollView {
			VStack(spacing: MaskinSpace.gapLoose) {
				header
				content
				WatchQuietButton(title: "End") { live.end() }
					.accessibilityLabel("End Live")
			}
			.padding(.horizontal, MaskinSpace.s1)
		}
		.containerBackground(for: .navigation) { WatchBackdrop() }
		.navigationBarBackButtonHidden(true)
		.onAppear { pulsing = true }
		.onChange(of: live.state) { old, new in
			if new == .speaking { speaker.speak(live.spokenText) } else if old == .speaking { speaker.stop() }
			if new == .ended { dismiss() }
		}
		.onChange(of: run.listening.phase) { _, phase in live.listeningChanged(phase) }
		.onChange(of: run.conversation.phase) { _, _ in forwardConversation() }
		.onChange(of: run.conversation.isWaitingToSend) { _, _ in forwardConversation() }
		// The speech ended on its own (or never started): the microphone reopens.
		.onChange(of: speaker.phase) { _, phase in
			// Counted when sound starts, like the answer screen's event.
			if phase == .speaking, live.state == .speaking {
				speechStartedAt = Date()
				WatchEvents.sink.record(
					WatchAnswerSpokenEvent(
						setting: SpokenAnswersSetting.stored(), spoken: live.spokenText, answer: live.answerText,
						source: .live))
			}
			guard phase == .idle || phase == .failed else { return }
			live.speechEnded()
		}
		// Wrist down, or anything that takes the screen away: Live pauses and waits for a tap.
		.onChange(of: scenePhase) { _, phase in
			if phase != .active { live.wristDown() }
		}
		.onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { note in
			let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
			if raw.flatMap(AVAudioSession.InterruptionType.init(rawValue:)) == .began { live.audioStopped() }
		}
		.onDisappear {
			live.end()
			speaker.stop()
		}
	}

	private func forwardConversation() {
		live.conversationChanged(
			phase: run.conversation.phase, answer: run.conversation.answer,
			waitingToSend: run.conversation.isWaitingToSend)
	}

	private var header: some View {
		HStack(spacing: MaskinSpace.gapDefault) {
			WatchTile(name: run.conversation.agentName)
			Text(run.conversation.agentName).font(WatchType.name()).foregroundStyle(MaskinColor.ink).lineLimit(1)
			Spacer(minLength: 0)
			Text("LIVE").font(WatchType.microMono()).tracking(0.8).foregroundStyle(MaskinColor.sigHi)
				.padding(.horizontal, MaskinSpace.s3)
				.background(MaskinSurface.fillStrong, in: Capsule())
				.accessibilityLabel("Live")
		}
	}

	@ViewBuilder
	private var content: some View {
		switch live.state {
		case .listening:
			ring(active: true)
			label("LISTENING")
			Text(run.listening.text.isEmpty ? "Say something" : run.listening.text)
				.font(WatchType.question()).foregroundStyle(MaskinColor.ink).multilineTextAlignment(.center)
		case .thinking:
			ring(active: false)
			label("THINKING")
			Text(live.heard).font(WatchType.caption()).foregroundStyle(MaskinColor.ink3)
				.multilineTextAlignment(.center).lineLimit(3)
		case .speaking:
			Button {
				if let speechStartedAt {
					WatchEvents.sink.record(WatchAnswerStoppedEvent(source: .live, speechStartedAt: speechStartedAt))
				}
				live.skip()
			} label: { WatchCapsule(title: "Stop", prominent: true, font: WatchType.action()) }
				.buttonStyle(.plain)
				.accessibilityLabel("Stop speaking")
			label("SPEAKING")
			Text(live.answerText).font(WatchType.body()).foregroundStyle(MaskinColor.ink)
				.frame(maxWidth: .infinity, alignment: .leading)
		case .mutedText:
			label("MUTED · TEXT ONLY")
			Text(live.answerText).font(WatchType.body()).foregroundStyle(MaskinColor.ink)
				.frame(maxWidth: .infinity, alignment: .leading)
			tapButton("Tap to talk")
		case .didntHear:
			ring(active: false)
			Text("Didn't hear you").font(WatchType.question()).foregroundStyle(MaskinColor.ink)
			tapButton("Tap to talk")
		case .weakSignal:
			WatchSpinner()
			Text("Weak signal").font(WatchType.question()).foregroundStyle(MaskinColor.ink)
			Text("Still sending.").font(WatchType.caption()).foregroundStyle(MaskinColor.ink3)
		case .noSignal:
			ring(active: false)
			Text("Can't reach Maskin").font(WatchType.question()).foregroundStyle(MaskinColor.ink)
			Text("Saved in the chat.").font(WatchType.caption()).foregroundStyle(MaskinColor.ink3)
			tapButton("Try again")
		case .paused(let reason):
			ring(active: false)
			Text(reason == .wristDown ? "Live paused" : "Audio stopped").font(WatchType.question())
				.foregroundStyle(MaskinColor.ink)
			Text(reason == .wristDown ? "Wrist down." : "The watch ended it.")
				.font(WatchType.caption()).foregroundStyle(MaskinColor.ink3)
			Button { live.resume() } label: { WatchCapsule(title: "Tap to resume", prominent: true) }
				.buttonStyle(.plain)
		case .ended:
			Color.clear
		}
	}

	private func label(_ text: String) -> some View {
		Text(text).font(WatchType.microMono()).tracking(0.8).foregroundStyle(MaskinColor.sigHi)
	}

	private func tapButton(_ title: String) -> some View {
		Button { live.tapToTalk() } label: { WatchCapsule(title: title, prominent: true) }.buttonStyle(.plain)
	}

	/// The mic ring: pulsing while the microphone is open, still when it is closed. Held still under
	/// Reduce Motion.
	private func ring(active: Bool) -> some View {
		Circle()
			.strokeBorder(active ? MaskinColor.sigHi : MaskinColor.ink4, lineWidth: WatchMetrics.ringStroke)
			.frame(width: WatchMetrics.mic, height: WatchMetrics.mic)
			.scaleEffect(active && pulsing && !reduceMotion ? 1.08 : 1)
			.animation(
				active && !reduceMotion ? .easeInOut(duration: 0.9).repeatForever(autoreverses: true) : nil,
				value: pulsing)
			.overlay {
				Capsule().fill(active ? MaskinColor.sigHi : MaskinColor.ink4)
					.frame(width: WatchMetrics.micGlyph.width, height: WatchMetrics.micGlyph.height)
			}
			.accessibilityHidden(true)
	}
}
