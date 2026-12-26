import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// Member detail (2k): who they are, their role and what it lets them do, and Remove. Owners and
/// admins change the role of anyone but an owner or themselves.
struct MemberDetailPage: View {
	let store: MembersStore
	let memberID: String
	/// Starts a chat with this person (entry point `person_message_page`). Nil hides the button.
	var onMessage: ((ChatParticipant, _ entryPoint: String) -> Void)?
	/// False for viewers, who cannot start chats: the button shows, disabled.
	var canMessage = true
	@Environment(\.dismiss) private var dismiss
	@State private var confirmRemove = false

	var body: some View {
		if let member = store.members.first(where: { $0.id == memberID }) {
			WorkspacePage(title: member.name) {
				PageCard(rows: [
					PageRowModel(
						id: "who", title: member.name, subtitle: Self.joinedText(member),
						avatar: (member.name, member.isAgent),
						accessory: .state(WorkspacePageState.member(role: member.role)))
				])
				PageGroupLabel(text: L10n.tr("Role"))
				PageCard(rows: roleRows(member))
				PageGroupLabel(text: L10n.tr("Access"))
				PageCard(rows: accessRows(member))
				if let error = store.actionError { FormError(error) }
				if store.canRemove(member) {
					Button("Remove from workspace", role: .destructive) { confirmRemove = true }
						.buttonStyle(.secondaryAction)
				}
			}
			.toolbar {
				if let onMessage, WorkspacePageState.canMessage(member, currentActorId: store.currentActorId) {
					ToolbarItem(placement: .primaryAction) {
						Button("Message", systemImage: "message") {
							onMessage(
								ChatParticipant(id: member.actorId, name: member.name, kind: .human), "person_message_page")
						}
						.disabled(!canMessage)
						.accessibilityLabel("Message \(member.name)")
					}
				}
			}
			.confirmationDialog(
				"Remove \(member.name)?", isPresented: $confirmRemove, titleVisibility: .visible
			) {
				Button("Remove from workspace", role: .destructive) {
					Task { if await store.remove(member) { dismiss() } }
				}
			} message: {
				Text("\(member.name) loses access to this workspace right away.")
			}
		} else {
			PageStatus(text: L10n.tr("This person is no longer in the workspace."))
		}
	}

	static func joinedText(_ member: WorkspaceMember) -> String {
		let kind = member.isAgent ? L10n.tr("Agent") : member.role.label
		guard let joined = member.joinedAt else { return kind }
		let date = UIFormat.date(joined, .dateTime.month(.abbreviated).day())
		return L10n.tr("{{kind}} \u{00B7} Joined {{date}}", ["kind": kind, "date": date])
	}

	private func roleRows(_ member: WorkspaceMember) -> [PageRowModel] {
		SettingsRowRules.roleChoices(current: member.role, canChange: store.canChangeRole(of: member)).map { choice in
			PageRowModel(
				id: choice.id, title: choice.title, subtitle: choice.subtitle,
				accessory: choice.isSelected ? .check : .none,
				action: choice.isTappable
					? { Task { await store.setRole(choice.role, for: member) } }
					: nil)
		}
	}

	/// What the role allows. Every member can edit items and use agents; managers also run people
	/// and integrations. Read-only here: the API has no per-person access switches.
	private func accessRows(_ member: WorkspaceMember) -> [PageRowModel] {
		SettingsRowRules.accessLines(for: member.role).map {
			PageRowModel(id: $0.id, title: $0.title, accessory: .state($0.state))
		}
	}
}
