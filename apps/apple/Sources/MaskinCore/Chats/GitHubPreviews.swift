import Foundation
import Observation

/// What the server says about one GitHub pull request or issue the workspace's own GitHub connection can read:
/// the title, the state, who opened it, the branches and when it last changed. Nothing else leaves the server
/// (no body, comments, checks or labels), and the phone never asks GitHub itself.
public struct GitHubPreview: Equatable, Sendable {
	public enum State: String, Sendable {
		case open, merged, closed, draft
	}

	public var kind: GitHubLink.Kind
	/// "owner/repo".
	public var repo: String
	public var number: Int
	public var title: String
	public var state: State
	/// The GitHub login, never a display name.
	public var author: String
	/// A pull request's branches; nil for an issue.
	public var headBranch: String?
	public var baseBranch: String?
	public var updatedAt: Date?

	public init(
		kind: GitHubLink.Kind, repo: String, number: Int, title: String, state: State, author: String,
		headBranch: String? = nil, baseBranch: String? = nil, updatedAt: Date? = nil
	) {
		self.kind = kind
		self.repo = repo
		self.number = number
		self.title = title
		self.state = state
		self.author = author
		self.headBranch = headBranch
		self.baseBranch = baseBranch
		self.updatedAt = updatedAt
	}

	/// "Pull request" or "Issue".
	public var kindLabel: String { kind == .pullRequest ? "Pull request" : "Issue" }

	/// "Open", "Merged", "Closed" or "Draft": the badge always carries the word, since Closed and Draft look alike.
	public var stateWord: String {
		switch state {
		case .open: "Open"
		case .merged: "Merged"
		case .closed: "Closed"
		case .draft: "Draft"
		}
	}

	/// The workspace status whose ring draws the state, in plain ink: Open is in progress (half ring), Draft is to do
	/// (dashed), Merged is done (solid with a tick), Closed is cancelled (cross). Never the GitHub word itself: the
	/// ring's stage list reads "closed" as done. The word stays beside the ring, so the state is never colour alone.
	public var statusKey: String {
		switch state {
		case .open: "in_progress"
		case .draft: "todo"
		case .merged: "done"
		case .closed: "cancelled"
		}
	}

	/// "feature into main", for a pull request.
	public var branches: String? {
		guard kind == .pullRequest, let head = headBranch, let base = baseBranch else { return nil }
		return "\(head) into \(base)"
	}

	/// "owner/repo · feature into main" (a pull request); nil for an issue, which has no summary line.
	public var summary: String? { branches.map { "\(repo) · \($0)" } }

	/// The first letter of the login, for the neutral avatar circle. No picture is fetched.
	public var authorInitial: String { author.first.map { String($0).uppercased() } ?? "" }

	/// What VoiceOver reads for the card: "Pull request, Open: Fix the login loop".
	public var cardLabel: String { "\(kindLabel), \(stateWord): \(title)" }

	// MARK: Reading the reply

	/// The preview in a reply body, or nil for anything that is not a full ok reply: the server answers every
	/// failure (no connection, not found, rate limited) with one shape, `{ ok: false }`, and a reply that is missing a field
	/// is treated the same way. `link` is what was asked for, so a reply about another thing is never drawn.
	public static func parse(_ data: Data, for link: GitHubLink) -> GitHubPreview? {
		guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], object["ok"] as? Bool == true
		else { return nil }
		func text(_ key: String) -> String? {
			(object[key] as? String).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.flatMap { $0.isEmpty ? nil : $0 }
		}
		guard let title = text("title"), let author = text("author"), let stateWord = text("state"),
			let state = State(rawValue: stateWord.lowercased())
		else { return nil }
		if let kind = text("kind"), kind.lowercased() != (link.kind == .pullRequest ? "pull" : "issue") { return nil }
		if let repo = text("repo"), repo.lowercased() != "\(link.owner)/\(link.repo)".lowercased() { return nil }
		if let number = object["number"] as? Int, number != link.number { return nil }
		let isPull = link.kind == .pullRequest
		// Draft only exists on a pull request.
		if !isPull, state == .merged || state == .draft { return nil }
		return GitHubPreview(
			kind: link.kind, repo: "\(link.owner)/\(link.repo)", number: link.number, title: title, state: state,
			author: author, headBranch: isPull ? text("headBranch") : nil, baseBranch: isPull ? text("baseBranch") : nil,
			updatedAt: text("updatedAt").flatMap(parseDate))
	}

	private static func parseDate(_ text: String) -> Date? {
		let fractional = ISO8601DateFormatter()
		fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
		if let date = fractional.date(from: text) { return date }
		let plain = ISO8601DateFormatter()
		plain.formatOptions = [.withInternetDateTime]
		return plain.date(from: text)
	}
}

extension GitHubLink {
	/// One reference, for the cache and the lookup cap: "owner/repo#pull#12", lower case.
	public var key: String { "\(owner)/\(repo)#\(kind == .pullRequest ? "pull" : "issue")#\(number)".lowercased() }

	/// The address on GitHub: what Open on GitHub and Copy link use.
	public var webURL: URL {
		URL(string: "https://github.com/\(owner)/\(repo)/\(kind == .pullRequest ? "pull" : "issues")/\(number)")
			?? URL(string: "https://github.com")!
	}

	/// The kind as the route names it.
	public var routeKind: String { kind == .pullRequest ? "pull" : "issue" }
}

/// Which GitHub links in a message are looked up. They share the cap of ten with objects.
public enum GitHubLinks {
	/// The pull request and issue links in the text, in order, each once. Code is never read as a link.
	public static func links(in markdown: String) -> [GitHubLink] {
		var seen = Set<String>()
		var found: [GitHubLink] = []
		for link in LinkScanner.links(in: markdown) where !link.isImage {
			guard let url = URL(string: link.href), let github = GitHubLink(url: url), seen.insert(github.key).inserted
			else { continue }
			found.append(github)
		}
		return found
	}

	/// The links that are looked up: what is left of the ten a message may look up once its object links are
	/// counted. The rest stay the plain chip.
	public static func lookups(in markdown: String, objectLookups: Int) -> [GitHubLink] {
		let room = max(0, LinkedMessageLayout.maxObjectLookupsPerMessage - objectLookups)
		guard room > 0 else { return [] }
		return Array(links(in: markdown).prefix(room))
	}
}

/// How one read ended. Every failure the server names comes back as `unavailable`; a request that did not get an
/// answer at all (offline, a server error) is `failed`.
public enum GitHubPreviewReply: Equatable, Sendable {
	case ok(GitHubPreview)
	case unavailable
	case failed
}

/// Reads one reference from the server. The app's version asks the workspace route with client label `ios`.
public protocol GitHubPreviewReading: Sendable {
	func read(_ link: GitHubLink) async -> GitHubPreviewReply
}

/// What the app knows about the GitHub links it has seen, one store per workspace. A reply is kept for 60 seconds
/// per reference, so a redraw never asks again, and an unavailable answer is kept too, so a thread of links to
/// repos that are not connected asks once. A failed read changes nothing that is already on screen.
@MainActor
@Observable
public final class GitHubPreviewStore {
	public enum Lookup: Equatable, Sendable {
		case ready(GitHubPreview)
		case unavailable
	}

	public static let cacheSeconds: TimeInterval = 60

	private struct Entry {
		var lookup: Lookup
		var at: Date
	}

	private var entries: [String: Entry] = [:]
	@ObservationIgnored private var inFlight = Set<String>()
	@ObservationIgnored private let reader: GitHubPreviewReading
	@ObservationIgnored private let now: @Sendable () -> Date

	public init(reader: GitHubPreviewReading, now: @escaping @Sendable () -> Date = { Date() }) {
		self.reader = reader
		self.now = now
	}

	/// What is known for the reference, even a little past its 60 seconds (the card stays up while it is read
	/// again). Nil until a read has finished. Reading it registers the caller to be redrawn when it changes.
	public func lookup(_ link: GitHubLink) -> Lookup? { entries[link.key]?.lookup }

	/// The preview, when the reference is known to be readable.
	public func preview(for link: GitHubLink) -> GitHubPreview? {
		if case .ready(let preview)? = lookup(link) { return preview }
		return nil
	}

	/// True when there is no answer yet, or the answer is older than 60 seconds, and no read is under way.
	public func needsRead(_ link: GitHubLink) -> Bool {
		guard !inFlight.contains(link.key) else { return false }
		guard let entry = entries[link.key] else { return true }
		return now().timeIntervalSince(entry.at) >= Self.cacheSeconds
	}

	/// Reads each reference that has no fresh answer, once however often it is listed, in parallel, and returns
	/// when they have all settled.
	public func resolve(_ links: [GitHubLink]) async {
		var listed = Set<String>()
		let wanted = links.filter { needsRead($0) && listed.insert($0.key).inserted }
		for link in wanted { inFlight.insert(link.key) }
		await withTaskGroup(of: (GitHubLink, GitHubPreviewReply).self) { group in
			for link in wanted {
				let reader = reader
				group.addTask { (link, await reader.read(link)) }
			}
			for await (link, reply) in group { apply(reply, for: link) }
		}
	}

	private func apply(_ reply: GitHubPreviewReply, for link: GitHubLink) {
		inFlight.remove(link.key)
		switch reply {
		case .ok(let preview): entries[link.key] = Entry(lookup: .ready(preview), at: now())
		case .unavailable: entries[link.key] = Entry(lookup: .unavailable, at: now())
		case .failed:
			// Nothing on screen changes: what was known stays. With nothing known, the plain chip stays and the
			// read is tried again after the same 60 seconds.
			if let held = entries[link.key] {
				entries[link.key] = Entry(lookup: held.lookup, at: now())
			} else {
				entries[link.key] = Entry(lookup: .unavailable, at: now())
			}
		}
	}

	/// Starts a read without waiting for it, for a view that is being drawn.
	public func ensure(_ link: GitHubLink) {
		guard needsRead(link) else { return }
		Task { await resolve([link]) }
	}
}
