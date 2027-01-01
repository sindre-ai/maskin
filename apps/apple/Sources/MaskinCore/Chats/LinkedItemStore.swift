import Foundation
import Observation

/// What a link in a message turned out to be.
public enum LinkedItem: Equatable, Sendable {
	/// A draft an integration can deliver (an email, a LinkedIn message or post, a Slack message).
	case draft(WorkObject, ObjectPreview)
	/// A page, document, picture or text the reader can look at.
	case file(FileReference)
	/// Any other object in this workspace: drawn with the shared card face.
	case object(LinkedObject)
	/// An object the lookup could not find. The lookup cannot tell a deleted object from a private
	/// one, and nothing is private inside a workspace, so the card says it was deleted.
	case deleted(LinkedTarget)
	/// A link whose address names another workspace: known from the address, never looked up.
	case otherWorkspace(LinkedOtherWorkspace)
	/// An agent in this workspace: drawn with the shared card face.
	case agent(LinkedAgent)
	/// A chat you are in: drawn with the shared card face.
	case chat(LinkedChat)
	/// A chat you cannot be shown, because you are not in it or it is gone. One answer for both, so the
	/// card says nothing about whether the chat exists.
	case chatUnavailable(LinkedTarget)
	/// Something that stays a link in the chat (a PDF): the drawer lists it as a compact row.
	case plain(LinkedReference)
	/// A loop in this workspace.
	case loop(LinkedLoop)
	/// A trigger in this workspace, found in the triggers list.
	case trigger(LinkedTrigger)

	/// Whether it is drawn as a card in the message.
	public var isCard: Bool {
		switch self {
		case .draft, .file, .object, .deleted, .loop, .trigger, .agent, .chat, .chatUnavailable, .otherWorkspace: true
		case .plain: false
		}
	}
}

/// The name and kind of a linked file that has no card.
public struct LinkedReference: Equatable, Sendable {
	public var target: LinkedTarget
	public var title: String
	/// "PDF", "File".
	public var kindLabel: String

	public init(target: LinkedTarget, title: String, kindLabel: String) {
		self.target = target
		self.title = title
		self.kindLabel = kindLabel
	}
}

public enum LinkedItemState: Equatable, Sendable {
	case loading
	/// Not looked up, or the lookup failed or found nothing usable (missing, in another workspace).
	/// The link stays as text; a failure is tried again later.
	case unavailable
	case ready(LinkedItem)

	public var item: LinkedItem? {
		if case .ready(let item) = self { return item }
		return nil
	}
}

/// Where a draft's approval stands, per object.
public enum DraftApprovalPhase: Equatable, Sendable {
	case approving
	case failed(String)
}

/// The start of a text or markdown file, for the card's preview.
public enum LinkedFileText: Equatable, Sendable {
	case loading
	case ready(String, isTruncated: Bool)
	/// Too big to preview, or not text: the card offers Open only.
	case failed
	/// The read did not go through; the card offers Retry.
	case error
}

/// Looks up what the objects and files a message links to are, remembers it, and approves drafts.
/// One lookup per target at a time however many views ask; a failure is retried on a later ask
/// after `retryAfter`, never on every redraw. Nothing here ever removes a link: a target that has
/// not resolved to a card simply stays text.
@MainActor
@Observable
public final class LinkedItemStore {
	private struct Entry {
		var state: LinkedItemState
		var failedAt: Date?
	}

	@ObservationIgnored private let objects: any ObjectDraftsRemote
	/// Saves an edited draft and approves it: the path the For you card takes too.
	@ObservationIgnored private let saver: DraftSaveAndApprove
	@ObservationIgnored private let files: any FilesRemote
	@ObservationIgnored private let places: (any LinkedPlacesRemote)?
	@ObservationIgnored private let loadActors: (@Sendable () async throws -> [ActorRef])?
	@ObservationIgnored private var actorsTask: Task<Void, Never>?
	@ObservationIgnored private let loadLoops: (@Sendable () async throws -> [LoopSummary])?
	@ObservationIgnored private let loadTriggers: (@Sendable () async throws -> TriggerListing)?
	/// The loops list and the triggers list, each read once and shared by every link that needs it
	/// (a message with five loops asks once). A copy older than `retryAfter` is read again, so a loop
	/// or trigger made a minute ago is found.
	@ObservationIgnored private var loopsHeld: Held<[String: LoopSummary]>?
	@ObservationIgnored private var loopsRead: Task<[LoopSummary], Error>?
	@ObservationIgnored private var triggersHeld: Held<TriggerListing>?
	@ObservationIgnored private var triggersRead: Task<TriggerListing, Error>?

	private struct Held<Value> {
		var value: Value
		var readAt: Date
	}
	/// Keeps a card in step with its object: an agent's edit re-reads the card instead of leaving the
	/// text the card first drew.
	@ObservationIgnored private var listener: Task<Void, Never>?
	@ObservationIgnored private let workspaceID: @MainActor () -> String?
	@ObservationIgnored private let memberWorkspaceName: @MainActor (String) -> String?
	@ObservationIgnored private let now: @MainActor () -> Date
	@ObservationIgnored private var inFlight: [String: Task<Void, Never>] = [:]
	@ObservationIgnored private var fileTextOrder: [String] = []
	@ObservationIgnored private var approvalKeys: [String: String] = [:]
	/// A failed lookup is not repeated sooner than this.
	public let retryAfter: TimeInterval

	private var entries: [String: Entry] = [:]
	/// The workspace's people and agents by id, read once: a card names its owner from here, so no
	/// card asks for its own.
	public private(set) var actorsByID: [String: ActorRef] = [:]
	public private(set) var approvals: [String: DraftApprovalPhase] = [:]
	public private(set) var fileTexts: [String: LinkedFileText] = [:]
	/// Who made each opened file, what it is attached to and when it was made, by file id.
	public private(set) var fileProperties: [String: FileProperties] = [:]
	@ObservationIgnored private var propertyReads: Set<String> = []
	/// A file larger than this is opened, not previewed in the message.
	public static let maxPreviewBytes = 1_000_000
	/// How much of a text the card keeps; the viewer has the rest.
	public static let previewCharacters = 30_000
	/// How many file texts are kept; the oldest read goes first.
	public static let maxCachedTexts = 20
	/// How many times a failed lookup is asked again by `resolveWithRetries`.
	public static let maxRetries = 4

	/// - Parameter workspaceName: the name of a workspace the reader belongs to, from the workspace
	///   switcher's list, or nil for one they are not in (a card for a link into another workspace
	///   names the first and says "another workspace" for the second).
	public init(
		objects: any ObjectDraftsRemote, files: any FilesRemote,
		actors: (@Sendable () async throws -> [ActorRef])? = nil, places: (any LinkedPlacesRemote)? = nil,
		loops: (@Sendable () async throws -> [LoopSummary])? = nil,
		triggers: (@Sendable () async throws -> TriggerListing)? = nil, events: EventHub? = nil,
		workspaceID: @escaping @MainActor () -> String?,
		workspaceName: @escaping @MainActor (String) -> String? = { _ in nil },
		retryAfter: TimeInterval = 30, now: @escaping @MainActor () -> Date = { Date() }
	) {
		self.objects = objects
		self.saver = DraftSaveAndApprove(remote: objects)
		self.files = files
		self.places = places
		self.loadActors = actors
		self.loadLoops = loops
		self.loadTriggers = triggers
		self.workspaceID = workspaceID
		self.memberWorkspaceName = workspaceName
		self.retryAfter = retryAfter
		self.now = now
		if let events { listen(to: events) }
	}

	/// `deinit` may run on any thread, so it only touches the (thread-safe) task handle: the
	/// subscription ends and the hub drops it instead of keeping it for the life of the process.
	deinit {
		listener?.cancel()
	}

	// MARK: Live updates

	private func listen(to hub: EventHub) {
		let stream = hub.subscribe()
		listener = Task { [weak self] in
			for await signal in stream {
				guard let self else { return }
				await self.handle(signal)
			}
		}
	}

	/// An event that names an object this store holds re-reads it, whatever the object's type (types
	/// are the workspace's own, so none is special). After a reconnect, events in the gap may be lost,
	/// so every held object is re-read.
	func handle(_ signal: HubSignal) async {
		switch signal {
		case .event(let event):
			guard let id = event.entityId?.lowercased() else { return }
			let target = LinkedTarget(kind: .object, uuid: id)
			guard isHeldObject(target) else { return }
			await refresh(target)
		case .reconnected:
			for key in entries.keys where key.hasPrefix("object:") {
				let target = LinkedTarget(kind: .object, uuid: String(key.dropFirst("object:".count)))
				if isHeldObject(target) { await refresh(target) }
			}
		}
	}

	/// A card that was drawn from an object (a draft or any other object), not one still loading or gone.
	private func isHeldObject(_ target: LinkedTarget) -> Bool {
		switch entries[target.key]?.state {
		case .ready(.draft)?, .ready(.object)?: true
		default: false
		}
	}

	// MARK: Reading

	/// Nil until something asked for the target. A link into another workspace is known at once, from
	/// its address.
	public func state(for target: LinkedTarget) -> LinkedItemState? {
		entries[target.key]?.state ?? otherWorkspace(target).map { LinkedItemState.ready(.otherWorkspace($0)) }
	}

	public func item(for target: LinkedTarget) -> LinkedItem? { state(for: target)?.item }

	/// True when the target is drawn as a card in a message.
	public func isCard(_ target: LinkedTarget) -> Bool { item(for: target)?.isCard == true }

	/// True when one of the targets is a draft that can still be approved (not yet approved or
	/// sent). The draft card then carries the yes, so a question beside it would ask it twice.
	public func hasApprovableDraft(in targets: [LinkedTarget]) -> Bool {
		targets.contains { target in
			guard case .draft(_, let preview)? = item(for: target) else { return false }
			return preview.delivery == nil || preview.delivery == .draft
		}
	}

	/// True when the link should be a card now. An object link counts before its answer is in (the
	/// card is a placeholder), so the message does not jump when the answer arrives; one that cannot
	/// be shown goes back to text.
	public func showsCard(_ target: LinkedTarget) -> Bool {
		guard let current = self.state(for: target) else { return target.kind != .file }
		switch current {
		case .loading: return target.kind != .file
		case .unavailable: return false
		case .ready(let item): return item.isCard
		}
	}

	/// The person or agent behind an id, once the workspace's actors have been read.
	public func owner(for id: String?) -> ActorRef? { id.flatMap { actorsByID[$0] } }

	/// The name of a workspace the reader belongs to; nil for one they are not in.
	public func workspaceName(for id: String) -> String? { memberWorkspaceName(id) }

	/// The name of the workspace being read, for the line under a Slack draft.
	/// The workspace the app is in now, for the web address of a link.
	public var currentWorkspaceID: String? { workspaceID() }
	public var currentWorkspaceName: String? { workspaceID().flatMap { memberWorkspaceName($0) } }

	/// Where a link into another workspace goes; nil for a link into the workspace being read.
	public func otherWorkspaceURL(for target: LinkedTarget) -> URL? {
		if case .ready(.otherWorkspace(let link))? = state(for: target) { return link.url }
		return nil
	}

	/// What the target's address says when it names a workspace other than the one being read.
	private func otherWorkspace(_ target: LinkedTarget) -> LinkedOtherWorkspace? {
		guard let there = target.workspaceID, let here = workspaceID(), there.lowercased() != here.lowercased()
		else { return nil }
		return LinkedOtherWorkspace(target: target, workspaceID: there)
	}

	// MARK: Resolving

	/// Looks up whatever is not known yet, in parallel. Returns when every target has settled.
	public func resolve(_ targets: [LinkedTarget]) async {
		var tasks: [Task<Void, Never>] = []
		for target in targets {
			if let task = startLookup(target) { tasks.append(task) }
		}
		for task in tasks { await task.value }
	}

	/// `resolve`, then asks again for what failed (not for what is missing), waiting `retryAfter`
	/// longer each time, up to `maxRetries`. Ends early when the caller's task is cancelled (the row
	/// left the screen).
	public func resolveWithRetries(_ targets: [LinkedTarget]) async {
		await resolve(targets)
		var attempt = 1
		while attempt <= Self.maxRetries, hasFailed(targets) {
			try? await Task.sleep(for: .seconds(retryAfter * Double(attempt)))
			if Task.isCancelled { return }
			await resolve(targets)
			attempt += 1
		}
	}

	/// True when a lookup for one of these failed in a way worth asking again.
	public func hasFailed(_ targets: [LinkedTarget]) -> Bool {
		targets.contains { entries[$0.key]?.failedAt != nil }
	}

	/// Starts (or joins) the lookup for a target unless it is settled or recently failed.
	private func startLookup(_ target: LinkedTarget) -> Task<Void, Never>? {
		// A link into another workspace is answered by its address: nothing is fetched for it.
		if otherWorkspace(target) != nil { return nil }
		if let running = inFlight[target.key] { return running }
		if let entry = entries[target.key] {
			switch entry.state {
			case .ready, .loading: return nil
			case .unavailable:
				// Only a failure is retried; a settled "not a card" is final (see `settle`).
				guard let failedAt = entry.failedAt, now().timeIntervalSince(failedAt) >= retryAfter else { return nil }
			}
		}
		entries[target.key] = Entry(state: .loading)
		if target.kind != .file { loadActorsOnce() }
		let task = Task { [weak self] in
			guard let self else { return }
			await self.lookup(target)
		}
		inFlight[target.key] = task
		return task
	}

	/// Reads the workspace's actors the first time an object is looked up; a failed read is tried
	/// again with the next lookup.
	private func loadActorsOnce() {
		guard actorsTask == nil, let loadActors else { return }
		actorsTask = Task { [weak self] in
			let loaded = try? await loadActors()
			guard let self else { return }
			if let loaded {
				self.actorsByID = Dictionary(loaded.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
			} else {
				self.actorsTask = nil
			}
		}
	}

	private func fetch(_ target: LinkedTarget, workspace: String?) async throws -> LinkedItem? {
		switch target.kind {
		case .object:
			return classify(try await objects.detail(objectId: target.uuid), workspace: workspace)
		case .agent:
			guard let agent = try await places?.agent(id: target.uuid) else { return nil }
			return .agent(agent)
		case .chat:
			guard let places else { return nil }
			return try await places.chat(id: target.uuid).map(LinkedItem.chat) ?? .chatUnavailable(target)
		case .file:
			let found = try await files.summaries(ids: [target.uuid]).first { $0.id.lowercased() == target.uuid }
			guard let found else { return nil }
			return classify(found)
		case .loop:
			return try await fetchLoop(target, workspace: workspace)
		case .trigger:
			return try await fetchTrigger(target)
		}
	}

	/// A loop is a card when it is in this workspace. The loops list has the counts; a loop the list
	/// does not hold (made since it was read) is read as an object, which has no counts, so the
	/// card leaves those facts out.
	private func fetchLoop(_ target: LinkedTarget, workspace: String?) async throws -> LinkedItem? {
		if loadLoops != nil, let found = try await loopSummaries()[target.uuid] {
			return .loop(LinkedLoop(target: target, summary: found))
		}
		let detail = try await objects.detail(objectId: target.uuid)
		if let current = workspace, detail.workspaceId.lowercased() != current.lowercased() { return nil }
		guard detail.object.type == "loop" else { return nil }
		return .loop(LinkedLoop(target: target, object: detail.object))
	}

	/// A trigger is read from the triggers list: there is no read of one trigger. One missing from a
	/// list that is known to be whole is gone. One missing from a list cut short, or no list at all,
	/// stays a link.
	private func fetchTrigger(_ target: LinkedTarget) async throws -> LinkedItem? {
		guard loadTriggers != nil else { return nil }
		func find(in listing: TriggerListing) -> Trigger? {
			listing.triggers.first { $0.id.lowercased() == target.uuid }
		}
		var listing = try await triggerListing(maxAge: retryAfter)
		// A trigger made since the list was read is not gone: before saying so, read the list again.
		if find(in: listing) == nil { listing = try await triggerListing(maxAge: Self.missRecheck) }
		if let found = find(in: listing) { return .trigger(LinkedTrigger(target: target, trigger: found)) }
		return listing.isComplete ? .deleted(target) : nil
	}

	private func loopSummaries() async throws -> [String: LoopSummary] {
		if let held = loopsHeld, now().timeIntervalSince(held.readAt) < retryAfter { return held.value }
		guard let loadLoops else { return [:] }
		let started = loopsRead == nil
		let task: Task<[LoopSummary], Error>
		if let running = loopsRead {
			task = running
		} else {
			task = Task { try await loadLoops() }
			loopsRead = task
		}
		defer { if started { loopsRead = nil } }
		let list = try await task.value
		let byID = Dictionary(list.map { ($0.id.lowercased(), $0) }, uniquingKeysWith: { _, last in last })
		loopsHeld = Held(value: byID, readAt: now())
		return byID
	}

	/// A list read less than this long ago is not read again to double-check a missing trigger.
	static let missRecheck: TimeInterval = 2

	private func triggerListing(maxAge: TimeInterval) async throws -> TriggerListing {
		if let held = triggersHeld, now().timeIntervalSince(held.readAt) < maxAge { return held.value }
		guard let loadTriggers else { return TriggerListing(triggers: [], isComplete: false) }
		let started = triggersRead == nil
		let task: Task<TriggerListing, Error>
		if let running = triggersRead {
			task = running
		} else {
			task = Task { try await loadTriggers() }
			triggersRead = task
		}
		defer { if started { triggersRead = nil } }
		let listing = try await task.value
		triggersHeld = Held(value: listing, readAt: now())
		return listing
	}

	private func lookup(_ target: LinkedTarget) async {
		defer { inFlight[target.key] = nil }
		// What counts as "this workspace" is fixed when the lookup starts: an answer that arrives
		// after a switch is dropped, not recorded as a permanent "not here".
		let workspace = workspaceID()
		do {
			let item = try await fetch(target, workspace: workspace)
			guard workspaceID() == workspace else {
				entries[target.key] = nil
				return
			}
			settle(target, with: item)
		} catch {
			if target.kind != .file, Self.isGone(error) {
				// Gone is final, and it is an answer: the card says so.
				entries[target.key] =
					workspaceID() == workspace ? Entry(state: .ready(.deleted(target)), failedAt: nil) : nil
				return
			}
			// A missing file is final; anything else (offline, a 5xx) is tried again later.
			entries[target.key] = Entry(state: .unavailable, failedAt: Self.isGone(error) ? nil : now())
		}
	}

	private func settle(_ target: LinkedTarget, with item: LinkedItem?) {
		entries[target.key] = Entry(state: item.map(LinkedItemState.ready) ?? .unavailable, failedAt: nil)
	}

	private static func isGone(_ error: Error) -> Bool {
		if let error = error as? ObjectsError { return error.message == ObjectsRemoteMessages.notFound }
		if let error = error as? FileError { return error.isNotFound }
		return false
	}

	/// An object is a card when it is in this workspace: the approval card for a draft worth acting
	/// on (it has a preview and text), the shared card face for anything else.
	func classify(_ detail: ObjectDetail, workspace: String?) -> LinkedItem? {
		if let current = workspace, detail.workspaceId.lowercased() != current.lowercased() { return nil }
		let object = detail.object
		let hasText = !(object.content ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
		if let preview = detail.preview, hasText { return .draft(object, preview) }
		return .object(LinkedObject(object: object, kindLabel: Self.label(forType: object.type)))
	}

	/// A file is a card when it can be read or heard in place: a page, a document, a picture, plain
	/// text or a sound.
	func classify(_ summary: FileSummary) -> LinkedItem {
		let reference = FileReference(
			id: summary.id, name: summary.name, mimeType: summary.mimeType, sizeBytes: summary.sizeBytes)
		switch summary.kind {
		case .markdown, .text, .html, .image, .audio, .video: return .file(reference)
		case .pdf, .source, .other:
			return .plain(
				LinkedReference(
					target: LinkedTarget(kind: .file, uuid: summary.id), title: summary.name,
					kindLabel: FileContentKind.label(forMime: summary.mimeType)))
		}
	}

	/// "bet" becomes "Bet", "customer_note" "Customer note".
	static func label(forType type: String) -> String {
		let words = type.replacingOccurrences(of: "_", with: " ").trimmingCharacters(in: .whitespaces)
		let label: String = words.isEmpty ? "Item" : words.prefix(1).uppercased() + words.dropFirst()
		return L10n.tr(label)
	}

	// MARK: File text

	/// Reads the start of a markdown or text file once. A file too large to preview, or not valid
	/// text, is `failed` (Open only); a read that did not go through is `error` (Retry).
	public func loadText(of file: FileReference) async {
		guard fileTexts[file.id] == nil else { return }
		guard file.sizeBytes <= Self.maxPreviewBytes else {
			remember(.failed, for: file.id)
			return
		}
		remember(.loading, for: file.id)
		do {
			let detail = try await files.file(id: file.id)
			guard let text = detail.text else {
				remember(.failed, for: file.id)
				return
			}
			let cut = text.count > Self.previewCharacters
			remember(.ready(cut ? String(text.prefix(Self.previewCharacters)) : text, isTruncated: cut), for: file.id)
		} catch {
			remember(.error, for: file.id)
		}
	}

	/// Reads who made a file, what it is attached to and its age, once per file. The card calls it when
	/// it opens. A read of the file itself that fails leaves nothing held, so the next open asks again;
	/// a failed read of the attached object only leaves that one item out.
	public func loadProperties(of file: FileReference) async {
		guard fileProperties[file.id] == nil, !propertyReads.contains(file.id) else { return }
		propertyReads.insert(file.id)
		defer { propertyReads.remove(file.id) }
		loadActorsOnce()
		let id = file.id.lowercased()
		guard let found = try? await files.summaries(ids: [file.id]).first(where: { $0.id.lowercased() == id })
		else { return }
		let title = try? await files.attachedObjectTitle(ofFile: file.id)
		fileProperties[file.id] = FileProperties(
			creatorID: found.createdBy, createdAt: found.createdAt ?? found.updatedAt, attachedTitle: title)
	}

	/// The whole file, for a card that plays it (audio) rather than reading its text.
	public func loadFile(id: String) async throws -> FileDetail {
		try await files.file(id: id)
	}

	/// Reads again after an error.
	public func retryText(of file: FileReference) async {
		guard fileTexts[file.id] == .error else { return }
		fileTexts[file.id] = nil
		await loadText(of: file)
	}

	private func remember(_ text: LinkedFileText, for id: String) {
		fileTexts[id] = text
		fileTextOrder.removeAll { $0 == id }
		fileTextOrder.append(id)
		while fileTextOrder.count > Self.maxCachedTexts {
			fileTexts[fileTextOrder.removeFirst()] = nil
		}
	}

	// MARK: Approving

	public func phase(of objectID: String) -> DraftApprovalPhase? { approvals[objectID] }

	public enum ApprovalResult: Equatable, Sendable {
		case approved(ObjectPreview)
		case failed(ObjectApprovalError)
	}

	/// A person's yes to a draft as it reads now. On success the card shows the new state and the
	/// caller tells the agent; a refusal because the draft changed re-reads it, so the card shows the
	/// text that would go out now.
	@discardableResult
	public func approve(objectID: String, preview: ObjectPreview) async -> ApprovalResult {
		guard approvals[objectID] != .approving else { return .failed(.other(L10n.tr("Already approving."))) }
		approvals[objectID] = .approving
		// One key per draft text until the server has answered for it: a retry after a lost reply
		// is the same request, not a second approval.
		let keyName = "\(objectID)|\(preview.contentHash)"
		let key = approvalKeys[keyName] ?? UUID().uuidString
		approvalKeys[keyName] = key
		let target = LinkedTarget(kind: .object, uuid: objectID)
		do {
			let updated = try await objects.approve(
				objectId: objectID, contentHash: preview.contentHash, idempotencyKey: key)
			approvalKeys[keyName] = nil
			approvals[objectID] = nil
			replacePreview(objectID: objectID, with: updated)
			return .approved(updated)
		} catch {
			let failure = (error as? ObjectApprovalError) ?? .other(L10n.tr("Couldn't approve this draft."))
			switch failure {
			case .offline, .other: break  // no answer: keep the key
			default: approvalKeys[keyName] = nil
			}
			if failure == .changed || failure == .notFound { await refresh(target) }
			// A draft that now reads approved or sent was approved already (a reply that never
			// reached us, or someone else): that is a yes, and the agent is told.
			if failure == .changed, case .draft(_, let now)? = item(for: target),
				now.delivery == .approved || now.delivery == .sent
			{
				approvals[objectID] = nil
				return .approved(now)
			}
			approvals[objectID] = .failed(failure.message)
			return .failed(failure)
		}
	}

	/// Saves the reader's edit to the draft, then approves the text as saved, in one step. An edit
	/// changes the fingerprint and withdraws any older approval, so the save comes first. An edit
	/// equal to the text shown is a plain approval. A draft that changed under the reader is not
	/// saved over and not approved: the card re-reads it and shows the new text. A failed save or
	/// approval leaves the edit with the caller, and a retry does not save twice.
	@discardableResult
	public func approve(objectID: String, preview: ObjectPreview, edit: DraftEdit) async -> ApprovalResult {
		let shown = DraftShown(objectId: objectID, preview: preview)
		guard edit.differs(from: shown) else { return await approve(objectID: objectID, preview: preview) }
		guard approvals[objectID] != .approving else { return .failed(.other(L10n.tr("Already approving."))) }
		approvals[objectID] = .approving
		let target = LinkedTarget(kind: .object, uuid: objectID)
		do {
			switch try await saver.run(shown, edit: edit) {
			case .approved(let updated), .alreadyApproved(let updated):
				approvals[objectID] = nil
				replacePreview(objectID: objectID, with: updated)
				return .approved(updated)
			case .alreadySent:
				// Nothing to approve: read it again so the card says "Sent". Not a yes, so the agent is
				// not told.
				approvals[objectID] = nil
				await refresh(target)
				return .failed(.changed)
			}
		} catch {
			let failure = Self.approvalFailure(for: error)
			if failure == .changed || failure == .notFound { await refresh(target) }
			approvals[objectID] = .failed(failure.message)
			return .failed(failure)
		}
	}

	private static func approvalFailure(for error: any Error) -> ObjectApprovalError {
		if let error = error as? ObjectApprovalError { return error }
		if let error = error as? DraftReviewError { return .other(error.message) }
		if let error = error as? ObjectsError {
			return error.isOffline ? .offline : .other(error.message)
		}
		return .other(L10n.tr("Couldn't save your edit. Nothing was sent."))
	}

	public func clearApprovalFailure(_ objectID: String) {
		if case .failed = approvals[objectID] { approvals[objectID] = nil }
	}

	// MARK: Editing an object card

	/// A failed edit, per object id, in words for the card; cleared by the next edit or `clearEditFailure`.
	public private(set) var editFailures: [String: String] = [:]
	/// Objects with an edit out, so a second tap waits.
	public private(set) var editing: Set<String> = []
	/// What the workspace's settings say, read once per workspace; never what failed to read.
	@ObservationIgnored private var workspaceStatuses: [String: [String: [String]]] = [:]
	/// The read in flight, so cards that ask together make one request.
	@ObservationIgnored private var statusReads: [String: Task<[String: [String]], Never>] = [:]

	/// The workspace's own status order for a type. Empty when it cannot be read or the workspace
	/// lists none for the type, and then the card offers no next-status button. A failed read is not
	/// held, so the next card asks again.
	public func statusOrder(forType type: String) async -> [String] {
		guard let workspace = workspaceID() else { return [] }
		if let held = workspaceStatuses[workspace] { return held[type] ?? [] }
		let read =
			statusReads[workspace]
			?? Task { [objects] in await objects.workspaceStatuses(workspaceId: workspace) }
		statusReads[workspace] = read
		let statuses = await read.value
		statusReads[workspace] = nil
		if !statuses.isEmpty { workspaceStatuses[workspace] = statuses }
		return statuses[type] ?? []
	}

	/// Saves a new text for a linked object. The agent behind the card is told by the server when
	/// `chat` is given. Returns whether it was saved; a failure is in `editFailures` for the card.
	@discardableResult
	public func saveText(objectID: String, text: String, chat: ObjectPatchChat?) async -> Bool {
		await edit(objectID: objectID, patch: ObjectPatch(content: text, chat: chat))
	}

	/// Moves a linked object to `status` (the phase after its own in the workspace's order).
	@discardableResult
	public func move(objectID: String, to status: String, chat: ObjectPatchChat?) async -> Bool {
		await edit(objectID: objectID, patch: ObjectPatch(status: status, chat: chat))
	}

	public func clearEditFailure(_ objectID: String) { editFailures[objectID] = nil }

	private func edit(objectID: String, patch: ObjectPatch) async -> Bool {
		guard !editing.contains(objectID) else { return false }
		editing.insert(objectID)
		editFailures[objectID] = nil
		defer { editing.remove(objectID) }
		let key = LinkedTarget(kind: .object, uuid: objectID).key
		do {
			let saved = try await objects.update(
				objectId: objectID, patch: patch, idempotencyKey: UUID().uuidString)
			if case .ready(.object(var card))? = entries[key]?.state {
				card.status = saved.status
				card.content = saved.content
				card.summary = LinkedObject.summary(from: saved.content)
				card.updatedAt = saved.updatedAt ?? card.updatedAt
				entries[key] = Entry(state: .ready(.object(card)), failedAt: nil)
			}
			return true
		} catch {
			let offline = (error as? ObjectsError)?.isOffline == true
			editFailures[objectID] = offline ? L10n.tr("You're offline.") : L10n.tr("Couldn't save your change.")
			return false
		}
	}

	private func replacePreview(objectID: String, with preview: ObjectPreview) {
		let key = LinkedTarget(kind: .object, uuid: objectID).key
		guard case .ready(.draft(let object, _))? = entries[key]?.state else { return }
		entries[key] = Entry(state: .ready(.draft(object, preview)), failedAt: nil)
	}

	/// Reads a target again, replacing what is held (a draft that changed). The card stays up
	/// while it reads, and stays if the read fails.
	public func refresh(_ target: LinkedTarget) async {
		if let running = inFlight[target.key] { await running.value }
		guard let item = try? await fetch(target, workspace: workspaceID()) else { return }
		settle(target, with: item)
	}
}

/// The words sent to the agent after a person approves a draft: what was approved, quoted exactly
/// as it reads so the agent doesn't have to guess.
public enum LinkedDraftMessage {
	public static func approved(title: String?, body: String) -> String {
		let name = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
		let quoted = body.components(separatedBy: "\n").map { "> \($0)" }.joined(separator: "\n")
		return "Approved \"\(name.isEmpty ? "Untitled" : name)\". Send it exactly as it reads:\n\n\(quoted)"
	}

	/// The words sent to the agent when a person skips a draft instead of approving it.
	public static let skipped = "Skip: do not send this draft"
}
