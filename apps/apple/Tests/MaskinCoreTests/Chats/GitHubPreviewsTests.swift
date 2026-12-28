import Foundation
import MaskinAPI
import Testing

@testable import MaskinCore

private func link(_ address: String) -> GitHubLink {
	GitHubLink(url: URL(string: address)!)!
}

private let pull = link("https://github.com/sindre-ai/maskin/pull/2653")
private let issue = link("https://github.com/sindre-ai/maskin/issues/12")

private func reply(_ fields: [String: Any]) -> Data {
	try! JSONSerialization.data(withJSONObject: fields)
}

private func okPullFields() -> [String: Any] {
	[
		"ok": true, "kind": "pull", "repo": "sindre-ai/maskin", "number": 2653, "title": "Chat links show state", "state": "open",
		"author": "octocat", "headBranch": "feat/links", "baseBranch": "main", "updatedAt": "2026-12-20T09:30:00Z",
	]
}

@Suite("GitHub previews: the reply")
struct GitHubPreviewReplyTests {
	@Test("an ok reply for a pull request reads every field")
	func okPull() throws {
		let preview = try #require(GitHubPreview.parse(reply(okPullFields()), for: pull))
		#expect(preview.kind == .pullRequest)
		#expect(preview.repo == "sindre-ai/maskin")
		#expect(preview.number == 2653)
		#expect(preview.title == "Chat links show state")
		#expect(preview.state == .open)
		#expect(preview.author == "octocat")
		#expect(preview.branches == "feat/links into main")
		#expect(preview.summary == "sindre-ai/maskin · feat/links into main")
		#expect(preview.updatedAt != nil)
		#expect(preview.cardLabel == "Pull request, Open: Chat links show state")
		#expect(preview.authorInitial == "O")
	}

	@Test("an issue has no branches and no summary, even if the reply carries them")
	func okIssue() throws {
		var fields = okPullFields()
		fields["kind"] = "issue"
		fields["number"] = 12
		fields["state"] = "closed"
		let preview = try #require(GitHubPreview.parse(reply(fields), for: issue))
		#expect(preview.kind == .issue)
		#expect(preview.headBranch == nil)
		#expect(preview.branches == nil)
		#expect(preview.summary == nil)
		#expect(preview.stateWord == "Closed")
	}

	@Test("the empty shape, a missing field or an unknown state is unavailable")
	func notOk() {
		#expect(GitHubPreview.parse(reply([:]), for: pull) == nil)
		#expect(GitHubPreview.parse(reply(["ok": false]), for: pull) == nil)
		var notOkButFull = okPullFields()
		notOkButFull["ok"] = false
		#expect(GitHubPreview.parse(reply(notOkButFull), for: pull) == nil)
		#expect(GitHubPreview.parse(Data("not json".utf8), for: pull) == nil)
		for missing in ["title", "author", "state"] {
			var fields = okPullFields()
			fields[missing] = nil
			#expect(GitHubPreview.parse(reply(fields), for: pull) == nil, "without \(missing)")
		}
		var odd = okPullFields()
		odd["state"] = "locked"
		#expect(GitHubPreview.parse(reply(odd), for: pull) == nil)
		var blank = okPullFields()
		blank["title"] = "   "
		#expect(GitHubPreview.parse(reply(blank), for: pull) == nil)
	}

	@Test("a reply about another thing than the link is never drawn")
	func mismatch() {
		var otherRepo = okPullFields()
		otherRepo["repo"] = "someone-else/maskin"
		#expect(GitHubPreview.parse(reply(otherRepo), for: pull) == nil)
		var otherNumber = okPullFields()
		otherNumber["number"] = 1
		#expect(GitHubPreview.parse(reply(otherNumber), for: pull) == nil)
		var otherKind = okPullFields()
		otherKind["kind"] = "issue"
		#expect(GitHubPreview.parse(reply(otherKind), for: pull) == nil)
		// An issue is never merged or a draft.
		var mergedIssue = okPullFields()
		mergedIssue["kind"] = "issue"
		mergedIssue["number"] = 12
		mergedIssue["state"] = "merged"
		#expect(GitHubPreview.parse(reply(mergedIssue), for: issue) == nil)
	}

	@Test("each state maps to a workspace status, never the GitHub word: Open in progress, Draft to do, Merged done, Closed cancelled")
	func statusKeys() {
		func state(_ s: GitHubPreview.State) -> GitHubPreview {
			GitHubPreview(kind: .pullRequest, repo: "a/b", number: 1, title: "t", state: s, author: "x")
		}
		#expect(state(.open).statusKey == "in_progress")
		#expect(state(.merged).statusKey == "done")
		#expect(state(.closed).statusKey == "cancelled")
		#expect(state(.draft).statusKey == "todo")
		#expect([GitHubPreview.State.open, .merged, .closed, .draft].map { state($0).stateWord } == ["Open", "Merged", "Closed", "Draft"])
	}

	@Test("a date with or without fractional seconds is read")
	func dates() throws {
		var fields = okPullFields()
		fields["updatedAt"] = "2026-12-20T09:30:00.123Z"
		#expect(try #require(GitHubPreview.parse(reply(fields), for: pull)).updatedAt != nil)
		fields["updatedAt"] = "yesterday"
		#expect(try #require(GitHubPreview.parse(reply(fields), for: pull)).updatedAt == nil)
	}
}

@Suite("GitHub previews: the request and the cap")
struct GitHubPreviewRequestTests {
	private let base = URL(string: "https://app.test")!

	@Test("the reference goes as parsed parts with client label ios, never as an address")
	func request() async throws {
		let reader = APIGitHubPreviews(
			baseURL: base, clientSource: "iphone", credentials: { MaskinCredentials(apiKey: "k", workspaceId: "w1") })
		let request = try #require(await reader.makeRequest(for: pull))
		#expect(request.httpMethod == "GET")
		let items = URLComponents(url: try #require(request.url), resolvingAgainstBaseURL: false)?.queryItems ?? []
		let query = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
		#expect(query == ["owner": "sindre-ai", "repo": "maskin", "kind": "pull", "number": "2653", "client": "ios"])
		#expect(request.url?.host == "app.test")
		#expect(request.url?.path == "/api/github-link-lookup")
		#expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer k")
		#expect(request.value(forHTTPHeaderField: "X-Workspace-Id") == "w1")
		#expect(request.url?.absoluteString.contains("github.com") == false)
	}

	@Test("GitHub links count toward the ten lookups a message shares with its objects")
	func cap() {
		let text = (1...12).map { "https://github.com/a/b/pull/\($0)" }.joined(separator: "\n")
		#expect(GitHubLinks.lookups(in: text, objectLookups: 0).count == 10)
		#expect(GitHubLinks.lookups(in: text, objectLookups: 4).count == 6)
		#expect(GitHubLinks.lookups(in: text, objectLookups: 10).isEmpty)
		#expect(GitHubLinks.lookups(in: text, objectLookups: 4).first?.number == 1)
	}

	@Test("a reference is looked up once however often it is written, and code is not a link")
	func onceAndNotInCode() {
		let text = """
			https://github.com/a/b/pull/1 and again [here](https://github.com/A/B/pull/1/files)
			`https://github.com/a/b/pull/2`
			```
			https://github.com/a/b/pull/3
			```
			https://github.com/a/b/issues/4
			"""
		#expect(GitHubLinks.links(in: text).map(\.key) == ["a/b#pull#1", "a/b#issue#4"])
	}

	@Test("a GitHub address on its own line is a card only once its reply is in, and counts toward the three")
	func cardLines() {
		let text = """
			Look at this
			https://github.com/a/b/pull/1
			https://github.com/a/b/pull/2
			https://github.com/a/b/pull/3
			https://example.com/page
			https://github.com/a/b/pull/4
			"""
		// Nothing has answered: no card, and a message with no card is nil as before.
		#expect(LinkCards.parts(of: "https://github.com/a/b/pull/1") == nil)
		// Pull request 2 has not answered: its line stays text, so the three cards are 1, 3 and the web page.
		let parts = LinkCards.parts(of: text, githubCard: { $0.number != 2 })
		let cards = (parts ?? []).compactMap { part -> String? in
			if case .card(let address) = part { return address }
			return nil
		}
		#expect(cards == ["https://github.com/a/b/pull/1", "https://github.com/a/b/pull/3", "https://example.com/page"])
	}

	@Test("the address a card opens is github.com, rebuilt from the parts")
	func webURL() {
		#expect(pull.webURL.absoluteString == "https://github.com/sindre-ai/maskin/pull/2653")
		#expect(issue.webURL.absoluteString == "https://github.com/sindre-ai/maskin/issues/12")
		#expect(link("https://www.github.com/sindre-ai/maskin/pull/2653/files#x").webURL == pull.webURL)
	}
}

/// Answers from a script and counts what it was asked.
private final class ScriptedReader: GitHubPreviewReading, @unchecked Sendable {
	private let lock = NSLock()
	private var replies: [GitHubPreviewReply]
	private var asked: [String] = []

	init(_ replies: [GitHubPreviewReply]) { self.replies = replies }

	var calls: [String] { lock.withLock { asked } }

	func read(_ link: GitHubLink) async -> GitHubPreviewReply {
		lock.withLock {
			asked.append(link.key)
			return replies.isEmpty ? .unavailable : replies.removeFirst()
		}
	}
}

private final class GitHubPreviewClock: @unchecked Sendable {
	private let lock = NSLock()
	private var current = Date(timeIntervalSince1970: 1_000_000)
	var date: Date { lock.withLock { current } }
	func advance(_ seconds: TimeInterval) { lock.withLock { current = current.addingTimeInterval(seconds) } }
}

@MainActor
@Suite("GitHub previews: the store")
struct GitHubPreviewStoreTests {
	private let sample = GitHubPreview(
		kind: .pullRequest, repo: "sindre-ai/maskin", number: 2653, title: "Chat links", state: .merged, author: "octocat")

	@Test("nothing is known until a read finishes, then the preview is held for 60 seconds")
	func cachesForAMinute() async {
		let reader = ScriptedReader([.ok(sample), .ok(sample)])
		let clock = GitHubPreviewClock()
		let store = GitHubPreviewStore(reader: reader, now: { clock.date })
		#expect(store.lookup(pull) == nil)
		#expect(store.needsRead(pull))
		await store.resolve([pull])
		#expect(store.preview(for: pull) == sample)
		await store.resolve([pull])
		#expect(reader.calls.count == 1)
		clock.advance(59)
		#expect(!store.needsRead(pull))
		clock.advance(2)
		#expect(store.needsRead(pull))
		// While it is read again the card stays.
		#expect(store.preview(for: pull) == sample)
		await store.resolve([pull])
		#expect(reader.calls.count == 2)
	}

	@Test("an unavailable answer is held too, so a thread of unconnected links asks once")
	func unavailableIsCached() async {
		let reader = ScriptedReader([.unavailable])
		let store = GitHubPreviewStore(reader: reader)
		await store.resolve([pull, pull])
		await store.resolve([pull])
		#expect(store.lookup(pull) == .unavailable)
		#expect(store.preview(for: pull) == nil)
		#expect(reader.calls.count == 1)
	}

	@Test("a failed read changes nothing that is on screen")
	func failedReadKeepsWhatWasKnown() async {
		let reader = ScriptedReader([.ok(sample), .failed])
		let clock = GitHubPreviewClock()
		let store = GitHubPreviewStore(reader: reader, now: { clock.date })
		await store.resolve([pull])
		clock.advance(61)
		await store.resolve([pull])
		#expect(store.preview(for: pull) == sample)
		// And it is not asked again at once.
		#expect(!store.needsRead(pull))
	}

	@Test("a failed first read leaves the plain chip and tries again after a minute")
	func failedFirstRead() async {
		let reader = ScriptedReader([.failed, .ok(sample)])
		let clock = GitHubPreviewClock()
		let store = GitHubPreviewStore(reader: reader, now: { clock.date })
		await store.resolve([pull])
		#expect(store.preview(for: pull) == nil)
		clock.advance(61)
		await store.resolve([pull])
		#expect(store.preview(for: pull) == sample)
	}

	@Test("two references are read in parallel and kept apart")
	func twoReferences() async {
		let other = GitHubPreview(kind: .issue, repo: "sindre-ai/maskin", number: 12, title: "Bug", state: .open, author: "mona")
		let reader = ScriptedReader([.ok(sample), .ok(other)])
		let store = GitHubPreviewStore(reader: reader)
		await store.resolve([pull, issue])
		#expect(Set(reader.calls) == [pull.key, issue.key])
		#expect(store.lookup(pull) != nil)
		#expect(store.lookup(issue) != nil)
	}
}
