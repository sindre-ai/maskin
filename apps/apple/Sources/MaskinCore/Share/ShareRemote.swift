import Foundation
import MaskinAPI
import OpenAPIRuntime

/// The workspace a share lands in: its name (shown on the sheet) and its real object types.
public struct ShareWorkspace: Sendable, Equatable {
	public var id: String
	public var name: String
	public var schema: ObjectsSchema

	public init(id: String, name: String, schema: ObjectsSchema) {
		self.id = id
		self.name = name
		self.schema = schema
	}
}

/// A conversation the share can be sent into.
public struct ShareConversation: Sendable, Equatable, Identifiable {
	public var id: String
	public var title: String
	public init(id: String, title: String) {
		self.id = id
		self.title = title
	}
}

/// An agent a share can start a chat with.
public struct ShareAgent: Sendable, Equatable, Identifiable {
	public var id: String
	public var name: String
	/// The agent's role line (its description), when it has one.
	public var role: String?
	public var isChiefOfStaff: Bool
	/// Where the agent's profile picture is served, when it has one.
	public var pictureURL: URL?
	/// The letters the agent chose for its avatar, when it set any.
	public var initials: String?

	public init(
		id: String, name: String, role: String? = nil, isChiefOfStaff: Bool = false,
		pictureURL: URL? = nil, initials: String? = nil
	) {
		self.id = id
		self.name = name
		self.role = role
		self.isChiefOfStaff = isChiefOfStaff
		self.pictureURL = pictureURL
		self.initials = initials
	}
}

/// What the share needs from the server. A protocol so posting is tested without one; the
/// production implementation wraps the generated client.
public protocol ShareRemote: Sendable {
	/// `GET /api/workspaces`, narrowed to the signed-in workspace.
	func workspace() async throws -> ShareWorkspace
	/// `GET /api/workspaces`: every workspace the person is in (for the picker). Schemas are not
	/// loaded here; `workspace()` fetches the chosen one's.
	func workspaces() async throws -> [ShareWorkspace]
	/// Recent, unarchived conversations of the workspace, newest first.
	func conversations() async throws -> [ShareConversation]
	/// The workspace's agents (`GET /api/actors`, agents only): Chief of Staff first, then by name.
	func agents() async throws -> [ShareAgent]
	/// `POST /api/conversations`: a new chat with `agentID`, the first message and its files in one
	/// call. Returns the chat's id. Failures carry the real status: a hiccup or no connection is
	/// transient, content the server refuses is `rejected`, and nothing here is ever `unknown`.
	func createChat(
		agentID: String, title: String, content: String, attachments: [ChatAttachmentRef], idempotencyKey: String
	) async throws -> String
	/// `POST /api/conversations/{id}/messages`.
	func sendChatMessage(
		conversationID: String, content: String, attachments: [ChatAttachmentRef], idempotencyKey: String
	) async throws
	/// `POST /api/objects`; returns the new object's id.
	func createObject(
		type: String, title: String, content: String, status: String, idempotencyKey: String
	) async throws -> String
	/// `POST /api/files` (base64 JSON, 10 MB cap); returns the new file's id.
	func uploadFile(name: String, mimeType: String, fileURL: URL, idempotencyKey: String) async throws -> String
	/// `POST /api/relationships`: the `attached` edge the web app writes for an object's files.
	func attach(fileID: String, toObject objectID: String, objectType: String, idempotencyKey: String) async throws
}

extension ShareRemote {
	public func workspaces() async throws -> [ShareWorkspace] { try await [workspace()] }
	public func conversations() async throws -> [ShareConversation] { [] }
	public func agents() async throws -> [ShareAgent] { [] }
	public func createChat(
		agentID: String, title: String, content: String, attachments: [ChatAttachmentRef], idempotencyKey: String
	) async throws -> String { throw ShareError.rejected }
	public func sendChatMessage(
		conversationID: String, content: String, attachments: [ChatAttachmentRef], idempotencyKey: String
	) async throws { throw ShareError.rejected }
}

/// Production `ShareRemote`. Nothing it throws carries a body, a token or shared content.
public struct APIShareRemote: ShareRemote {
	private let client: Client
	private let workspaceID: String

	/// The same relationship the web writes when a file is attached to an object.
	static let attachedRelation = "attached"

	/// Where pictures are served from. Without it agents come back without a picture address.
	private let baseURL: URL?

	public init(client: Client, workspaceID: String, baseURL: URL? = nil) {
		self.client = client
		self.workspaceID = workspaceID
		self.baseURL = baseURL
	}

	public func workspace() async throws -> ShareWorkspace {
		do {
			let output = try await client.get_sol_api_sol_workspaces()
			switch output {
			case .ok(let ok):
				let rows = try APIObjectsRemote.convert(ok.body.json, as: [ShareWorkspaceDTO].self)
				guard let row = rows.first(where: { $0.id == workspaceID }) else { throw ShareError.noWorkspace }
				let schema = row.settings.map(APIObjectsRemote.schema(from:)) ?? .fallback
				return ShareWorkspace(id: row.id, name: row.name, schema: schema)
			case .undocumented(let status, _): throw Self.failure(status: status)
			}
		} catch { throw Self.map(error) }
	}

	public func workspaces() async throws -> [ShareWorkspace] {
		do {
			let output = try await client.get_sol_api_sol_workspaces()
			switch output {
			case .ok(let ok):
				let rows = try APIObjectsRemote.convert(ok.body.json, as: [ShareWorkspaceDTO].self)
				return rows.map { ShareWorkspace(id: $0.id, name: $0.name, schema: .fallback) }
			case .undocumented(let status, _): throw Self.failure(status: status)
			}
		} catch { throw Self.map(error) }
	}

	public func conversations() async throws -> [ShareConversation] {
		do {
			let page = try await APIChatsSource(client: client, workspaceID: workspaceID)
				.list(archived: false, limit: 25, offset: 0)
			return page.conversations.map { ShareConversation(id: $0.id, title: $0.title) }
		} catch { throw Self.map(error) }
	}

	public func agents() async throws -> [ShareAgent] {
		do {
			let actors = try await APIChatsSource(client: client, workspaceID: workspaceID).actors()
			// Pictures are a nicety: a failed lookup leaves the initials.
			let looks =
				(try? await APIActorPicturesSource(client: client, workspaceID: workspaceID).pictures())
				?? ActorLooks()
			return actors.filter { $0.participant.kind == .agent }
				.map { actor in
					ShareAgent(
						id: actor.id, name: actor.participant.name, role: actor.summary,
						isChiefOfStaff: actor.isChiefOfStaff,
						pictureURL: looks.picturePaths[actor.id].flatMap { path in
							baseURL.flatMap { URL(string: path, relativeTo: $0)?.absoluteURL }
						},
						initials: looks.initials[actor.id])
				}
				.sorted { ($0.isChiefOfStaff ? 0 : 1, $0.name) < ($1.isChiefOfStaff ? 0 : 1, $1.name) }
		} catch { throw Self.map(error) }
	}

	public func createChat(
		agentID: String, title: String, content: String, attachments: [ChatAttachmentRef], idempotencyKey: String
	) async throws -> String {
		do {
			let created = try await APIChatsSource(client: client, workspaceID: workspaceID).create(
				title: title, participantIDs: [agentID], initialMessage: content,
				initialMetadata: ChatSendMetadata(attachments: attachments, startedFrom: .share),
				idempotencyKey: idempotencyKey)
			return created.id
		} catch {
			// The saved-share cleanup deletes what it can't name, and a share must never be lost to
			// a failure nobody understood: anything unnamed here counts as a server problem to retry.
			if let chats = error as? ChatsError, let status = chats.status { throw Self.failure(status: status) }
			let mapped = Self.map(error)
			throw mapped == .unknown ? ShareError.server : mapped
		}
	}

	public func sendChatMessage(
		conversationID: String, content: String, attachments: [ChatAttachmentRef], idempotencyKey: String
	) async throws {
		do {
			_ = try await APIChatsSource(client: client, workspaceID: workspaceID).send(
				conversationID: conversationID, content: content,
				metadata: ChatSendMetadata(attachments: attachments), idempotencyKey: idempotencyKey)
		} catch let error as ChatsHTTPError {
			throw Self.failure(status: error.status)
		} catch { throw Self.map(error) }
	}

	public func createObject(
		type: String, title: String, content: String, status: String, idempotencyKey: String
	) async throws -> String {
		do {
			let output = try await IdempotencyKey.bind(idempotencyKey) {
				try await client.post_sol_api_sol_objects(
					.init(
						headers: .init(x_hyphen_workspace_hyphen_id: workspaceID),
						body: .json(
							.init(
								_type: type, title: title.isEmpty ? nil : title,
								content: content.isEmpty ? nil : content, status: status))))
			}
			switch output {
			case .created(let created): return try created.body.json.id
			case .badRequest, .notFound, .conflict: throw ShareError.rejected
			case .internalServerError: throw ShareError.server
			case .undocumented(let status, _): throw Self.failure(status: status)
			}
		} catch { throw Self.map(error) }
	}

	public func uploadFile(
		name: String, mimeType: String, fileURL: URL, idempotencyKey: String
	) async throws -> String {
		do {
			// Read only now, and drop the base64 copy as soon as the request body is built.
			let data = try Data(contentsOf: fileURL, options: .mappedIfSafe)
			let output = try await IdempotencyKey.bind(idempotencyKey) {
				try await client.post_sol_api_sol_files(
					.init(
						headers: .init(x_hyphen_workspace_hyphen_id: workspaceID),
						body: .json(
							.init(
								name: name, mime_type: mimeType, content: data.base64EncodedString(),
								encoding: .base64))))
			}
			switch output {
			case .created(let created): return try created.body.json.id
			case .badRequest: throw ShareError.fileRejected(name: name)
			case .internalServerError: throw ShareError.server
			case .undocumented(let status, _): throw Self.failure(status: status)
			}
		} catch { throw Self.map(error) }
	}

	public func attach(
		fileID: String, toObject objectID: String, objectType: String, idempotencyKey: String
	) async throws {
		do {
			let output = try await IdempotencyKey.bind(idempotencyKey) {
				try await client.post_sol_api_sol_relationships(
					.init(
						headers: .init(x_hyphen_workspace_hyphen_id: workspaceID),
						body: .json(
							.init(
								source_type: objectType, source_id: objectID, target_type: "file",
								target_id: fileID, _type: Self.attachedRelation))))
			}
			switch output {
			case .created: return
			case .badRequest: throw ShareError.rejected
			case .notFound: throw ShareError.rejected
			case .internalServerError: throw ShareError.server
			case .undocumented(let status, _): throw Self.failure(status: status)
			}
		} catch { throw Self.map(error) }
	}

	static func failure(status: Int) -> ShareError {
		switch status {
		case 401: .sessionExpired
		case 408, 429, 500...599: .server
		case 400...499: .rejected
		default: .unknown
		}
	}

	static func map(_ error: Error) -> ShareError {
		if let error = error as? ShareError { return error }
		var current: Error? = error
		while let e = current {
			if let url = e as? URLError {
				let offline: Set<URLError.Code> = [
					.notConnectedToInternet, .networkConnectionLost, .cannotConnectToHost,
					.cannotFindHost, .timedOut, .dataNotAllowed,
				]
				return offline.contains(url.code) ? .offline : .server
			}
			current = (e as? ClientError)?.underlyingError
		}
		return .unknown
	}
}

private struct ShareWorkspaceDTO: Decodable {
	var id: String
	var name: String
	var settings: JSONValue?
}
