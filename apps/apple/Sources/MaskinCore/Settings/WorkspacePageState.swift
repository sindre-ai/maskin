import Foundation

/// How a trailing state reads on a pushed workspace page: Patina for on/active, grey for
/// paused/revoked, amber only for "needs sign-in", plain ink for anything else.
public enum PageStateTone: Equatable, Sendable {
	case active, muted, notice, plain
}

public struct PageState: Equatable, Sendable {
	/// How the trailing word is drawn. A state is a quiet word, with a dot when it is a status; an
	/// action (Connect) is a small bordered button, so the two never look alike.
	public enum Style: Equatable, Sendable {
		case text, status, action
	}

	public var text: String
	public var tone: PageStateTone
	public var style: Style
	public init(_ text: String, _ tone: PageStateTone, style: Style = .text) {
		self.text = text
		self.tone = tone
		self.style = style
	}
}

/// Row state mapping for the pushed Members, Integrations, Triggers and Keys pages.
public enum WorkspacePageState {
	public static func trigger(enabled: Bool) -> PageState {
		enabled ? PageState(L10n.tr("On"), .active) : PageState(L10n.tr("Paused"), .muted)
	}

	public static func integration(_ state: ConnectedIntegration.State) -> PageState {
		switch state {
		case .connected: PageState(L10n.tr("Connected"), .active, style: .status)
		// The fix (Reconnect, Finish setup) is a button in Needs attention, once. The row says the state.
		case .needsReconnect, .disconnected: PageState(L10n.tr("Needs sign-in"), .notice, style: .status)
		case .incomplete: PageState(L10n.tr("Setup not finished"), .notice, style: .status)
		}
	}

	public static var integrationAvailable: PageState { PageState(L10n.tr("Connect"), .plain, style: .action) }
	public static var integrationConnecting: PageState { PageState(L10n.tr("Connecting"), .muted) }

	/// The line under an integration's name: never a provider id, only a name or a sentence.
	public static func integrationSubtitle(_ state: ConnectedIntegration.State, account: String?)
		-> String
	{
		switch state {
		case .connected: account.map { L10n.tr("Connected as {{name}}", ["name": $0]) } ?? L10n.tr("Connected")
		case .needsReconnect, .disconnected, .incomplete: L10n.tr("Needs sign-in")
		}
	}

	public static var integrationAvailableSubtitle: String { L10n.tr("Not connected") }

	public static func member(role: MemberRole) -> PageState { PageState(role.label, .plain) }

	/// The line under a member's name: "Owner · you" for yourself, "Agent" for an agent.
	public static func memberSubtitle(isAgent: Bool, role: MemberRole, isYou: Bool) -> String? {
		if isAgent { return L10n.tr("Agent") }
		return isYou ? L10n.tr("{{role}} · you", ["role": role.label]) : nil
	}

	/// Whether a Members row carries a Message icon: every person but you; agents open their own page.
	public static func canMessage(_ member: WorkspaceMember, currentActorId: String?) -> Bool {
		!member.isAgent && member.actorId != currentActorId
	}

	public static var activeKey: PageState { PageState(L10n.tr("Active"), .active) }

	/// An agent's trailing state on the Members page: Working is the only signal; Idle, Paused and
	/// Failed are quiet grey. Nil while the agents list has not resolved the agent yet.
	public static func agent(_ status: AgentStatus?) -> PageState? {
		guard let status else { return nil }
		return PageState(status.label, status == .running ? .active : .muted)
	}

	/// A connected MCP client reads "Connected" in Patina; tapping it disconnects.
	public static var mcpClientConnected: PageState { PageState(L10n.tr("Connected"), .active) }

	/// "Read + write · last call 4m ago" / "Read only".
	public static func mcpClientSubtitle(_ client: MCPClient, relativeTo now: Date = Date()) -> String {
		guard let last = client.lastCallAt else { return client.access.label }
		let formatter = RelativeDateTimeFormatter()
		formatter.unitsStyle = .abbreviated
		formatter.locale = UIFormat.locale
		return L10n.tr(
			"{{access}} · last call {{when}}",
			["access": client.access.label, "when": formatter.localizedString(for: last, relativeTo: now)])
	}

	/// The sub line of a trigger row: the plain-language When, or "Paused".
	public static func triggerSubtitle(_ trigger: Trigger) -> String {
		trigger.enabled ? trigger.summary : L10n.tr("Paused")
	}

	/// Whether the person can add or remove people and change roles on the Members page.
	public static func canManageMembers(_ role: MemberRole) -> Bool { role.canManage }
}
