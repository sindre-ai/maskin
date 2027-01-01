import Foundation

/// The watch's four areas, one flat level a Digital Crown turn apart: For You (decisions), Chats
/// (the mic first), Flows and Briefing. Only used while the `watch-four-areas` flag is on.
public enum WatchArea: Int, CaseIterable, Sendable {
	case forYou, chats, flows, briefing

	/// The flag id in `FLAGS` (`apps/dev/src/lib/feature-flags.ts`) that switches the areas on.
	public static let flagID = "watch-four-areas"

	/// Where the app opens: asking is the daily habit, so Chats with the mic first.
	public static let opening: WatchArea = .chats

	/// Where a `maskin-watch://` link lands in the four areas.
	public struct Link: Equatable, Sendable {
		public var area: WatchArea
		/// The flow whose summary opens, for `flow/<id>`.
		public var flowID: String?
		/// The daily player opens and plays, for `brief`.
		public var playsBriefing = false
	}

	/// `ask` opens Chats, `needs-you` opens For You, `brief` opens the player in Briefing and
	/// `flow/<id>` opens that flow in Flows. Anything else is not ours.
	public static func link(for url: URL) -> Link? {
		guard url.scheme == "maskin-watch" else { return nil }
		switch url.host {
		case "ask": return Link(area: .chats)
		case "needs-you": return Link(area: .forYou)
		case "brief": return Link(area: .briefing, playsBriefing: true)
		case "flow": return Link(area: .flows, flowID: url.pathComponents.dropFirst().first)
		default: return nil
		}
	}
}
