import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The words for a call's state, shared by the call bar and the pill.
extension LiveMeetingSession {
	var statusLine: String {
		LiveCallStatus.text(
			phase: voice.phase, isMuted: voice.isMuted, failure: voice.failure,
			notice: voice.notice ?? connectionNotice, leadName: lead.name,
			hasWords: !voice.transcript.isEmpty, yourTurn: voice.isYourTurn)
	}

	/// The full-screen call's state line: only Muted, Connecting, Reconnecting, a note about the
	/// connection or an error. Nil while the call is simply running.
	var stateLine: String? {
		LiveCallStatus.stateLine(
			isConnected: voice.isConnected, hasConnected: hasConnected, isMuted: voice.isMuted,
			failure: voice.failure, notice: voice.notice ?? connectionNotice)
	}

	var title: String { LiveCallStatus.title(kind: kind, leadName: lead.name) }
}

/// A round call control: 40 pt, with the 44 pt hit area the system adds around a button.
private let callControlSize = MaskinSpace.s14 + MaskinSpace.s4

struct CallClock: View {
	let session: LiveMeetingSession
	/// The thread header's capsule sets the time in the mono face.
	var mono = false
	var body: some View {
		TimelineView(.periodic(from: .now, by: 1)) { context in
			let text = Text(LiveMeetingFormat.duration(session.elapsed(at: context.date)))
			if mono {
				text.font(MaskinTypeface.mono(MaskinFontSize.t13, weight: .semibold, relativeTo: .subheadline))
					.foregroundStyle(MaskinColor.sigInk).monospacedDigit()
			} else {
				text.maskinText(.subhead).foregroundStyle(MaskinColor.ink3).monospacedDigit()
			}
		}
	}
}

/// A round mute button, the same in the banner, the bar and the pill.
private struct MuteButton: View {
	let session: LiveMeetingSession
	var body: some View {
		Button {
			session.toggleMute()
			MaskinHaptics.play(.light)
		} label: {
			Image(systemName: session.voice.isMuted ? "mic.slash.fill" : "mic.fill")
				.maskinSymbol(MaskinFontSize.t16, weight: .medium)
				.foregroundStyle(session.voice.isMuted ? MaskinSurface.onInverse : MaskinColor.ink)
				.frame(width: callControlSize, height: callControlSize)
				.background(session.voice.isMuted ? MaskinSurface.inverse : MaskinSurface.fillStrong, in: Circle())
		}
		.buttonStyle(.maskinPressed(.shrink))
		.accessibilityLabel(session.voice.isMuted ? L10n.tr("Unmute") : L10n.tr("Mute"))
	}
}

private struct EndButton: View {
	let action: () -> Void
	var body: some View {
		Button {
			MaskinHaptics.play(.medium)
			action()
		} label: {
			Image(systemName: "phone.down.fill")
				.maskinSymbol(MaskinFontSize.t16, weight: .medium)
				.foregroundStyle(MaskinSurface.onInverse)
				.frame(width: callControlSize, height: callControlSize)
				.background(MaskinColor.danger, in: Circle())
		}
		.buttonStyle(.maskinPressed(.shrink))
		.accessibilityLabel("End call")
	}
}

private struct OpenButton: View {
	let action: () -> Void
	var body: some View {
		Button {
			MaskinHaptics.play(.light)
			action()
		} label: {
			Image(systemName: "chevron.up")
				.maskinSymbol(MaskinFontSize.t16, weight: .medium)
				.foregroundStyle(MaskinColor.ink)
				.frame(width: callControlSize, height: callControlSize)
				.background(MaskinSurface.fillStrong, in: Circle())
		}
		.buttonStyle(.maskinPressed(.shrink))
		.accessibilityLabel("Open call")
	}
}

/// Five bars that dance while the agent speaks and rest low otherwise.
private struct CallWaveform: View {
	let active: Bool
	var height: CGFloat = 24
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	private static let peaks: [CGFloat] = [10, 20, 14, 24, 12]

	var body: some View {
		HStack(spacing: MaskinSpace.s1) {
			ForEach(Array(Self.peaks.enumerated()), id: \.offset) { index, peak in
				WaveBar(peak: peak / 24 * height, rest: 6 / 24 * height, active: active && !reduceMotion, delay: Double(index) * 0.12)
			}
		}
		.frame(height: height)
		.accessibilityHidden(true)
	}

	private struct WaveBar: View {
		let peak: CGFloat
		let rest: CGFloat
		let active: Bool
		let delay: Double
		@State private var up = false

		var body: some View {
			Capsule().fill(MaskinColor.sigInk)
				.frame(width: 3, height: active && up ? peak : rest)
				.onChange(of: active, initial: true) { _, on in
					guard on else {
						withAnimation(MaskinMotion.quick) { up = false }
						return
					}
					withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true).delay(delay)) { up = true }
				}
		}
	}
}

/// The call in the thread while it is minimised: the call bar above the composer, so the person can
/// type while the call runs. The full-screen call (`LiveCallFullScreen`) covers the thread until the
/// chevron or a swipe down minimises it; the bar's Open (or a tap on the bar) brings it back.
struct LiveCallPanel: View {
	let session: LiveMeetingSession
	let onEnd: () -> Void
	@Environment(\.horizontalSizeClass) private var sizeClass

	var body: some View {
		LiveCallBar(session: session, onOpen: { session.isMinimized = false }, onEnd: onEnd)
			// Regular width: a centred bar, not a bar across the window.
			.frame(maxWidth: LiveMeetingMetrics.captionsMaxWidth(regularWidth: sizeClass == .regular) ?? .infinity)
			.frame(maxWidth: .infinity)
	}
}

/// What the thread shows while a call has just started and nothing has been said: no typing hint.
struct LiveCallEmptyState: View {
	let session: LiveMeetingSession

	var body: some View {
		VStack(spacing: MaskinSpace.s5) {
			Image(systemName: session.voice.isMuted ? "mic.slash" : "waveform")
				.maskinSymbol(MaskinFontSize.t24, weight: .light)
				.foregroundStyle(MaskinColor.ink4)
				.accessibilityHidden(true)
			Text(
					session.voice.isMuted
						? L10n.tr("You're muted") : L10n.tr("Say something to {{name}}", ["name": session.lead.name]))
				.maskinText(.headline).foregroundStyle(MaskinColor.ink)
				.multilineTextAlignment(.center)
			Text(
					session.voice.isMuted
						? L10n.tr("Tap Mic to talk.") : L10n.tr("What you say and what comes back appears here."))
				.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
				.multilineTextAlignment(.center)
		}
		.frame(maxWidth: .infinity)
		.padding(.vertical, MaskinSpace.s14 * 2)
		.padding(.horizontal, MaskinSpace.s10)
		.accessibilityElement(children: .combine)
	}
}

/// The call as a 64 pt capsule: waveform, who and what's happening, the clock, Mute, End and Open. In
/// the thread it is the minimised call, above the composer; on every other screen it floats above the
/// tab bar. Tap it, or Open, to go back to the full-screen call.
struct LiveCallBar: View {
	let session: LiveMeetingSession
	let onOpen: () -> Void
	let onEnd: () -> Void

	var body: some View {
		HStack(spacing: MaskinSpace.s4) {
			Button(action: onOpen) {
				HStack(spacing: MaskinSpace.s7) {
					CallWaveform(active: session.voice.phase == .speaking && !session.voice.isMuted, height: 24)
					VStack(alignment: .leading, spacing: 0) {
						Text(session.lead.name).maskinText(.subhead).fontWeight(.bold)
							.foregroundStyle(MaskinColor.ink).lineLimit(1)
						Text(session.statusLine).maskinText(.caption).foregroundStyle(MaskinColor.ink3).lineLimit(1)
					}
					Spacer(minLength: MaskinSpace.s2)
					CallClock(session: session)
				}
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.accessibilityLabel("Live call with \(session.lead.name), return to the call")
			MuteButton(session: session)
			EndButton(action: onEnd)
			OpenButton(action: onOpen)
		}
		.padding(.leading, MaskinSpace.s9)
		.padding(.trailing, MaskinSpace.s4)
		.frame(height: MaskinSpace.touchMin + MaskinSpace.s9 + MaskinSpace.s4)
		.background(MaskinSurface.card, in: Capsule())
		.overlay(Capsule().strokeBorder(MaskinSurface.line, lineWidth: 1))
		.shadow(color: MaskinColor.overlayDim.opacity(0.18), radius: MaskinSpace.s8, y: MaskinSpace.s4)
	}
}

/// On every other screen while a call runs: tap to go back to it.
struct LiveCallPill: View {
	let session: LiveMeetingSession
	let onOpen: () -> Void
	let onEnd: () -> Void

	var body: some View {
		LiveCallBar(session: session, onOpen: onOpen, onEnd: onEnd)
			.padding(.horizontal, MaskinSpace.s7)
	}
}
