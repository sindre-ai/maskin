import Foundation

/// Why a share did not go through, as a sentence the sheet can show. Carries no ids, tokens,
/// response bodies or shared content.
public enum ShareError: Error, Equatable, Sendable {
	/// No session in the shared keychain.
	case signedOut
	/// Signed in, but no workspace was ever chosen.
	case noWorkspace
	/// The keychain could not be read (device locked before first unlock, keychain error).
	case sessionUnreadable
	/// The server rejected the saved key: it was revoked or rotated.
	case sessionExpired
	case offline
	/// Nothing was shared that Maskin can take.
	case nothingToShare
	/// The server refused the content (a 4xx other than auth).
	case rejected
	case fileRejected(name: String)
	case server
	/// The offline queue holds as many shares as it may.
	case queueFull
	/// The offline queue can't be written (no App Group, disk full).
	case queueUnavailable
	/// The workspace has no agent to start a chat with.
	case noAgents
	case unknown

	public var message: String {
		switch self {
		case .signedOut: L10n.tr("Open Maskin to sign in, then share again.")
		case .noWorkspace: L10n.tr("Open Maskin and choose a workspace, then share again.")
		case .sessionUnreadable: L10n.tr("Couldn't read your Maskin sign-in. Unlock your device or open Maskin.")
		case .sessionExpired: L10n.tr("Your Maskin sign-in expired. Open Maskin to sign in again.")
		case .offline: L10n.tr("You're offline. Your share is kept, so you can try again.")
		case .nothingToShare: L10n.tr("There's nothing here Maskin can take.")
		case .rejected: L10n.tr("Maskin couldn't accept this. Check the title and try again.")
		case .fileRejected(let name): L10n.tr("Maskin couldn't accept {{name}}.", ["name": name])
		case .server: L10n.tr("Maskin had a problem on its side. Try again in a moment.")
		case .queueFull: L10n.tr("Too many shares are waiting to send. Open Maskin while online, then share again.")
		case .queueUnavailable: L10n.tr("You're offline and this share couldn't be saved for later.")
		case .noAgents: L10n.tr("There are no agents in this workspace yet. Add one in Maskin, then share again.")
		case .unknown: L10n.tr("Something went wrong. Try again.")
		}
	}

	/// Whether Retry can help. Signed-out and nothing-to-share need the user to act elsewhere.
	public var isRetryable: Bool {
		switch self {
		case .offline, .server, .unknown, .rejected, .fileRejected, .sessionUnreadable,
			.queueUnavailable:
			true
		case .signedOut, .noWorkspace, .sessionExpired, .nothingToShare, .queueFull, .noAgents: false
		}
	}

	/// A failure a later try (the queue draining) can get past: connectivity or the server, as
	/// opposed to a refusal of the content itself.
	public var isTransient: Bool {
		switch self {
		case .offline, .server, .sessionUnreadable: true
		default: false
		}
	}

	/// Whether the fix is in the main app (the sheet offers "Open Maskin").
	public var needsApp: Bool {
		switch self {
		case .signedOut, .noWorkspace, .sessionExpired, .noAgents: true
		default: false
		}
	}
}
