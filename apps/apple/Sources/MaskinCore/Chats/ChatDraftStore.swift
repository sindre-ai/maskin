import Foundation
import Observation

/// Unsent text per conversation, kept for the life of the process so switching threads (or the
/// split view rebuilding its detail column) never throws away what someone was typing. Never
/// written to disk and never sent anywhere; cleared on sign-out.
///
/// `ChatComposerModel.bind(conversationID:)` writes here on every keystroke; the Team list reads
/// `draft(for:)` to show "Draft: {text}" in a row. Reads inside a SwiftUI `body` are observed, so
/// a row updates as its own draft changes.
@MainActor
public enum ChatDraftStore {
	/// One conversation's draft. Observation tracks a property per object, so a row that reads
	/// `draft(for:)` is invalidated only when its own conversation's draft changes. One shared
	/// dictionary made every row re-evaluate on every keystroke in any thread.
	@Observable
	final class Entry {
		var text: String?
	}

	/// The entries are looked up, never observed: only each entry's `text` is.
	final class Storage {
		var entries: [String: Entry] = [:]

		func entry(for conversationID: String) -> Entry {
			if let entry = entries[conversationID] { return entry }
			let entry = Entry()
			entries[conversationID] = entry
			return entry
		}
	}

	static let storage = Storage()

	/// The saved draft, or nil when there is nothing unsent. Whitespace-only text never counts.
	public static func draft(for conversationID: String) -> String? { storage.entry(for: conversationID).text }

	public static func text(for conversationID: String) -> String { draft(for: conversationID) ?? "" }

	public static func set(_ text: String, for conversationID: String) {
		let entry = storage.entry(for: conversationID)
		let value = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : text
		// Writing an unchanged value still wakes the readers.
		if entry.text != value { entry.text = value }
	}

	public static func clearAll() {
		for entry in storage.entries.values where entry.text != nil { entry.text = nil }
	}
}
