import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// The live call, full screen: it opens over the thread when a call starts. The agent's picture, large
/// and centred (it breathes while the agent speaks, rests otherwise and dims while the call is muted or
/// connecting), the name, the line being said in large type, and three buttons: Mute, End, More. The
/// clock is top right. The chevron top left, or a swipe down, minimises it to the call bar above the
/// chat (`LiveCallPanel`), where the text box is back.
///
/// The state line under the name is there only for what needs saying (Muted, Connecting, Reconnecting,
/// a note about the connection, or an error with its next step). Everything else is in More.
struct LiveCallFullScreen: View {
	let session: LiveMeetingSession
	let mentioned: [MentionedObject]
	let onInvite: () -> Void
	let onOpenObject: (MentionedObject) -> Void
	let onEnd: () -> Void
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@Environment(\.horizontalSizeClass) private var sizeClass
	@Environment(\.accessibilityReduceMotion) private var reduceMotion
	@State private var breathing = false

	private var regular: Bool { sizeClass == .regular }

	/// The agent is talking: the picture breathes. Muted does not matter, the agent's voice is still heard.
	private var agentSpeaking: Bool { session.voice.phase == .speaking && !session.voice.isYourTurn }
	/// Tapping the picture cuts the agent off, as tapping the orb did.
	private var canInterrupt: Bool { agentSpeaking && !session.voice.isMuted }
	private var dimmed: Bool { session.voice.isMuted || !session.voice.isConnected }

	var body: some View {
		VStack(spacing: 0) {
			topBar
			picture.padding(.top, MaskinSpace.s14)
			Text(session.lead.name).maskinText(.title).foregroundStyle(MaskinColor.ink)
				.lineLimit(1).padding(.top, MaskinSpace.s10)
				.accessibilityAddTraits(.isHeader)
			stateLine
			words
			controls
		}
		.padding(.horizontal, MaskinSpace.s11)
		.padding(.bottom, MaskinSpace.s12)
		.frame(maxWidth: LiveMeetingMetrics.captionsMaxWidth(regularWidth: regular) ?? .infinity)
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.background { MaskinSurface.grouped.ignoresSafeArea() }
		// Swipe down to minimise.
		.gesture(
			DragGesture(minimumDistance: MaskinSpace.s12).onEnded { drag in
				if drag.translation.height > MaskinSpace.s14 * 3, abs(drag.translation.width) < drag.translation.height {
					minimise()
				}
			}
		)
		.onChange(of: session.voice.isConnected, initial: true) { _, _ in session.noteConnection() }
		.accessibilityElement(children: .contain)
		.accessibilityAddTraits(.isModal)
	}

	private func minimise() {
		MaskinHaptics.play(.light)
		session.isMinimized = true
	}

	// MARK: Pieces

	private var topBar: some View {
		HStack {
			Button(action: minimise) {
				Image(systemName: "chevron.down").maskinSymbol(MaskinFontSize.t16, weight: .semibold)
					.foregroundStyle(MaskinColor.ink)
					.frame(width: MaskinSpace.touchMin, height: MaskinSpace.touchMin)
					.background(MaskinSurface.fillStrong, in: Circle())
			}
			.buttonStyle(.maskinPressed(.shrink))
			.accessibilityLabel("Minimise call")
			Spacer()
			CallClock(session: session)
		}
		.padding(.top, MaskinSpace.s7)
	}

	/// The agent's own picture, no coloured circle behind it. Hidden from VoiceOver unless it can be
	/// tapped to interrupt: the name carries who the call is with.
	private var picture: some View {
		ActorAvatar(
			name: session.lead.name, kind: session.lead.kind == .agent ? .agent : .human,
			size: Self.pictureSize, seed: session.lead.id)
			.scaleEffect(breathing ? 1.05 : 1)
			.opacity(dimmed ? 0.5 : 1)
			.animation(MaskinMotion.fade, value: dimmed)
			.contentShape(Rectangle())
			.onTapGesture {
				guard canInterrupt else { return }
				MaskinHaptics.play(.light)
				session.voice.interrupt()
			}
			.accessibilityHidden(!canInterrupt)
			.accessibilityLabel("Interrupt \(session.lead.name)")
			.accessibilityAddTraits(.isButton)
			// A slow breath, 1.00 to 1.05 and back about every 2.4 s, only while the agent speaks. The
			// call's level is not tied in: a fixed breath is the cheap version the design allows.
			.onChange(of: agentSpeaking && !reduceMotion, initial: true) { _, breathe in
				if breathe {
					withAnimation(.easeInOut(duration: 1.2).repeatForever(autoreverses: true)) { breathing = true }
				} else {
					withAnimation(MaskinMotion.quick) { breathing = false }
				}
			}
	}

	/// 168 pt.
	static let pictureSize = MaskinSpace.s14 * 5 + MaskinSpace.s4

	/// Reserves its line so the picture does not move when the state appears. An error may run to 3
	/// lines with the next step, never cut to one.
	private var stateLine: some View {
		let line = session.stateLine
		return Text(line ?? " ").maskinText(.subhead)
			.foregroundStyle(session.voice.failure == nil ? MaskinColor.ink3 : MaskinColor.danger)
			.lineLimit(session.voice.failure == nil ? 2 : 3)
			.multilineTextAlignment(.center)
			.fixedSize(horizontal: false, vertical: true)
			.padding(.top, MaskinSpace.s2)
			.accessibilityHidden(line == nil)
	}

	/// What is being said, in large type: the agent's latest words, the caption being the content.
	/// Captions off in More hides it.
	@ViewBuilder
	private var words: some View {
		Group {
			if session.showsCaptions {
				if let line = session.latestAgentLine, !line.isEmpty {
					Text(line).maskinText(.sheetTitle).foregroundStyle(MaskinColor.ink)
						.lineLimit(6).truncationMode(.head)
				} else {
					Text("Say something. What comes back appears here.").maskinText(.body)
						.foregroundStyle(MaskinColor.ink4)
				}
			}
		}
		.multilineTextAlignment(.center)
		.frame(maxWidth: .infinity, maxHeight: .infinity)
		.padding(.vertical, MaskinSpace.s9)
		.accessibilityLabel("Caption")
	}

	private var controls: some View {
		HStack(alignment: .top, spacing: MaskinSpace.s2) {
			Button {
				session.toggleMute()
				MaskinHaptics.play(.light)
			} label: {
				CallActionLabel(
					title: session.voice.isMuted ? L10n.tr("Unmute") : L10n.tr("Mute"),
					symbol: session.voice.isMuted ? "mic.slash.fill" : "mic.fill",
					emphasis: session.voice.isMuted ? .inverse : .quiet)
			}
			.buttonStyle(.maskinPressed(.shrink))
			Button {
				MaskinHaptics.play(.medium)
				onEnd()
			} label: {
				CallActionLabel(title: L10n.tr("End"), symbol: "phone.down.fill", emphasis: .danger)
			}
			.buttonStyle(.maskinPressed(.shrink))
			.accessibilityLabel("End call")
			Menu {
				moreMenu
			} label: {
				CallActionLabel(title: L10n.tr("More"), symbol: "ellipsis", emphasis: .quiet)
			}
			.accessibilityLabel("More")
		}
		.frame(maxWidth: LiveMeetingMetrics.controlsMaxWidth(regularWidth: regular) ?? .infinity)
	}

	/// Speaker, captions, search, invite, and where they apply the pace and the objects mentioned.
	@ViewBuilder
	private var moreMenu: some View {
		Button {
			session.toggleSpeaker()
			MaskinHaptics.play(.light)
		} label: {
			Label(
				session.usesSpeaker ? L10n.tr("Speaker") : L10n.tr("Earpiece"),
				systemImage: session.usesSpeaker ? "speaker.wave.2.fill" : "ear")
		}
		Button {
			session.showsCaptions.toggle()
			MaskinHaptics.play(.light)
		} label: {
			Label(
				session.showsCaptions ? L10n.tr("Captions on") : L10n.tr("Captions off"),
				systemImage: session.showsCaptions ? "captions.bubble.fill" : "captions.bubble")
		}
		if session.hasPendingWords {
			Button { session.sendNow() } label: { Label("Send now", systemImage: "arrow.up") }
		}
		Button(action: searchWhileOnCall) { Label("Search while on the call", systemImage: "magnifyingglass") }
		Button(action: onInvite) { Label("Invite an agent", systemImage: "person.badge.plus") }
		// How the agent's replies are delivered: with breaks to react, or straight through.
		// Only the dictation call paces replies; the Realtime call is already a live conversation.
		if session.isDictating {
			Picker(
				"Pace",
				selection: Binding(get: { session.dictation.pace }, set: { session.dictation.pace = $0 })
			) {
				ForEach(LiveCallPace.allCases) { Text($0.title).tag($0) }
			}
		}
		if !mentioned.isEmpty {
			Section("Mentioned in this call") {
				ForEach(mentioned.prefix(8)) { object in
					Button {
						// Opening an object leaves the thread: fold to the bar first, which follows the person.
						session.isMinimized = true
						onOpenObject(object)
					} label: { Label(object.title, systemImage: "doc.text") }
				}
			}
		}
	}

	/// Search without ending the call: the call folds to the bar, which follows the person to the
	/// search screen (the pill shows wherever the call's panel is not).
	private func searchWhileOnCall() {
		MaskinHaptics.play(.light)
		session.isMinimized = true
		runtime?.selectedTab = .search
	}
}

/// One labelled round control in the full-screen call's bottom row.
private struct CallActionLabel: View {
	enum Emphasis { case quiet, inverse, danger }
	@Environment(\.horizontalSizeClass) private var sizeClass
	let title: String
	let symbol: String
	let emphasis: Emphasis

	var body: some View {
		VStack(spacing: MaskinSpace.s3) {
			Image(systemName: symbol)
				.maskinSymbol(MaskinFontSize.t16, weight: .medium)
				.foregroundStyle(foreground)
				.frame(width: size, height: size)
				.background(fill, in: Circle())
			Text(title).maskinText(.caption).foregroundStyle(MaskinColor.ink3)
				.multilineTextAlignment(.center).lineLimit(1)
		}
		.frame(maxWidth: .infinity)
		.accessibilityElement(children: .combine)
	}

	/// 64 pt in regular width, the phone's size otherwise.
	private var size: CGFloat { LiveMeetingMetrics.controlSize(regularWidth: sizeClass == .regular) }

	private var foreground: Color {
		switch emphasis {
		case .quiet: MaskinColor.ink
		case .inverse, .danger: MaskinSurface.onInverse
		}
	}

	private var fill: Color {
		switch emphasis {
		case .quiet: MaskinSurface.fillStrong
		case .inverse: MaskinSurface.inverse
		case .danger: MaskinColor.danger
		}
	}
}
