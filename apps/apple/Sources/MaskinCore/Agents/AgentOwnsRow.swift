import Foundation

/// What the "Owns" line under an agent's name shows. Same rule as the web header: a viewer sees
/// nothing for an agent that owns nothing yet, an editor sees one tappable "Add what this agent
/// owns" line, and once there is text the "Owns" label and the text show for everyone.
public enum AgentOwnsRow: Equatable, Sendable {
	/// No row at all.
	case hidden
	/// One tappable line that starts the edit, with no "Owns" label.
	case addPrompt
	/// The "Owns" label and the text field.
	case owns

	public static var addPromptTitle: String { L10n.tr("Add what this agent owns") }

	/// - Parameters:
	///   - text: What the field holds now (the draft, so the row follows typing).
	///   - canEdit: False for a viewer.
	///   - editing: The field has focus, so an empty field stays a field while it is typed into.
	public static func resolve(text: String, canEdit: Bool, editing: Bool) -> AgentOwnsRow {
		if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (canEdit && editing) { return .owns }
		return canEdit ? .addPrompt : .hidden
	}
}
