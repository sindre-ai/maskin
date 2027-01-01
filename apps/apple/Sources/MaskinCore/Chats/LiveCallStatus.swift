import Foundation

/// The words a live call shows for where it stands: one line in the call bar and the pill, and the
/// state line of the full-screen call.
public enum LiveCallStatus {
	/// The call bar's line. Failure and notices win over the phase; muted wins over listening.
	public static func text(
		phase: LiveVoicePhase, isMuted: Bool, failure: String?, notice: String?, leadName: String,
		hasWords: Bool, yourTurn: Bool = false
	) -> String {
		if let failure { return failure }
		if let notice { return notice }
		if isMuted { return L10n.tr("Muted") }
		switch phase {
		case .listening: return hasWords ? L10n.tr("Hearing you…") : L10n.tr("Listening…")
		case .thinking: return L10n.tr("Working on it…")
		case .speaking: return yourTurn ? L10n.tr("Your turn…") : L10n.tr("{{name}} is speaking…", ["name": leadName])
		}
	}

	/// The full-screen call's state line. The agent's picture already shows listening and speaking, so
	/// the line is there only for what needs saying: an error with its next step, a note about the
	/// connection, Connecting, Reconnecting and Muted. Nil means no line.
	public static func stateLine(
		isConnected: Bool, hasConnected: Bool, isMuted: Bool, failure: String?, notice: String?
	) -> String? {
		if let failure { return failure }
		if let notice { return notice }
		if !isConnected { return hasConnected ? L10n.tr("Reconnecting…") : L10n.tr("Connecting…") }
		if isMuted { return L10n.tr("Muted") }
		return nil
	}

	/// "LIVE · with Relay" for the banner, "LIVE BRIEFING · with Relay" for the daily briefing.
	public static func title(kind: LiveMeetingKind, leadName: String) -> String {
		kind == .dailyBriefing
			? L10n.tr("LIVE BRIEFING · with {{name}}", ["name": leadName])
			: L10n.tr("LIVE · with {{name}}", ["name": leadName])
	}
}
