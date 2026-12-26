import Foundation

/// What a person needs to read, check and approve something an agent wants to send: the
/// `preview` the server computes for an object that carries a deliverable `kind` (an email, a
/// LinkedIn message or post, a Slack message). Drawn the same way on the web, here and in Claude.
/// Never stored: the server rebuilds it from the object's current text on every read.
public struct ObjectPreview: Sendable, Equatable, Hashable, Codable {
	public struct Recipient: Sendable, Equatable, Hashable, Codable {
		/// `to` or `cc`.
		public var role: String
		public var name: String?
		public var address: String?

		public init(role: String, name: String? = nil, address: String? = nil) {
			self.role = role
			self.name = name
			self.address = address
		}

		/// "Name <address>" when both are known, never one without the other.
		public var displayText: String {
			switch (name, address) {
			case let (name?, address?): "\(name) <\(address)>"
			case let (name?, nil): name
			case let (nil, address?): address
			default: ""
			}
		}
	}

	/// A labelled line that is not a recipient or the subject: the account a post is published as,
	/// a Slack channel.
	public struct Detail: Sendable, Equatable, Hashable, Codable {
		public var label: String
		public var value: String

		public init(label: String, value: String) {
			self.label = label
			self.value = value
		}
	}

	/// One picture or video of a post, as a workspace file. The server binds the list of file ids into
	/// the content hash, so adding, removing, swapping or reordering a picture withdraws an approval.
	public struct Media: Sendable, Equatable, Hashable, Codable, Identifiable {
		public var fileId: String
		public var name: String
		public var mimeType: String

		public var id: String { fileId }

		public init(fileId: String, name: String, mimeType: String) {
			self.fileId = fileId
			self.name = name
			self.mimeType = mimeType
		}

		public var isImage: Bool {
			["image/png", "image/jpeg", "image/webp", "image/gif"].contains(
				mimeType.lowercased().split(separator: ";").first.map(String.init) ?? "")
		}

		public var isVideo: Bool { mimeType.lowercased().hasPrefix("video/") }
	}

	/// The author line of a post: the name and the line under it. Not part of the approval.
	public struct Author: Sendable, Equatable, Hashable, Codable {
		public var name: String?
		public var headline: String?

		public init(name: String? = nil, headline: String? = nil) {
			self.name = name
			self.headline = headline
		}
	}

	/// The network a social post is drawn for.
	public enum PostNetwork: String, Sendable, Equatable, Hashable, CaseIterable {
		case linkedin, instagram, facebook

		public init?(kind: String) {
			switch kind {
			case "linkedin_post": self = .linkedin
			case "instagram_post": self = .instagram
			case "facebook_post": self = .facebook
			default: return nil
			}
		}

		public var displayName: String {
			switch self {
			case .linkedin: "LinkedIn"
			case .instagram: "Instagram"
			case .facebook: "Facebook"
			}
		}
	}

	/// Where the draft stands, read from the object's own events.
	public enum Delivery: String, Sendable, Equatable, Hashable, Codable {
		case draft, approved, sent
	}

	/// `email`, `linkedin_message`, `linkedin_connection_request`, `linkedin_post`, `slack_message`.
	public var kind: String
	/// Human label of the kind: "Email", "LinkedIn post".
	public var label: String
	public var recipients: [Recipient]
	public var subject: String?
	public var details: [Detail]
	/// The message this draft answers, shown above the draft so it is read in context. Not sent and
	/// not part of the approval (the server leaves it out of the content hash).
	public var context: String?
	/// The exact text that would go out.
	public var body: String
	/// Required fields that are empty. While any is missing the draft cannot be approved.
	public var missing: [String]
	/// Things to check before approving, in plain words.
	public var warnings: [String]
	/// Fingerprint of what would go out. Send it back when approving so a draft that changed since
	/// it was shown is refused.
	public var contentHash: String
	public var delivery: Delivery?
	/// The pictures and video of a post, in the order the network shows them. Nil for any other kind
	/// (and for a server that does not send it yet). Bound into the content hash by the server.
	public var media: [Media]?
	/// Who a post is shown as, when the draft names one. Nil otherwise.
	public var author: Author?
	/// The longest text the network takes, in characters (LinkedIn 3,000, Instagram 2,200, Facebook
	/// 63,206). Nil when the kind has no limit.
	public var maxLength: Int?

	public init(
		kind: String, label: String, recipients: [Recipient] = [], subject: String? = nil,
		details: [Detail] = [], context: String? = nil, body: String, missing: [String] = [], warnings: [String] = [],
		contentHash: String, delivery: Delivery? = nil, media: [Media]? = nil, author: Author? = nil,
		maxLength: Int? = nil
	) {
		self.kind = kind
		self.label = label
		self.recipients = recipients
		self.subject = subject
		self.details = details
		self.context = context
		self.body = body
		self.missing = missing
		self.warnings = warnings
		self.contentHash = contentHash
		self.delivery = delivery
		self.media = media
		self.author = author
		self.maxLength = maxLength
	}

	/// The network when this draft is a social post, else nil.
	public var postNetwork: PostNetwork? { PostNetwork(kind: kind) }

	/// The detail lines to draw above the text. A post draws its pictures itself, so the line that
	/// lists their file ids is left out.
	public var visibleMetaRows: [Detail] {
		guard postNetwork != nil else { return metaRows }
		return metaRows.filter { $0.label != "Images or video" }
	}

	/// The original message, trimmed; nil when the draft answers nothing.
	public var originalMessage: String? {
		let trimmed = context?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		return trimmed.isEmpty ? nil : trimmed
	}

	/// "Mette Holm wrote": the person the draft goes to, who sent the original. "In reply to" when no
	/// recipient has a name, the same words as the web.
	public var originalMessageLabel: String { Self.originalMessageLabel(for: recipients) }

	public static func originalMessageLabel(for recipients: [Recipient]) -> String {
		let to = recipients.first { $0.role == "to" } ?? recipients.first
		let name = to?.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
		return name.isEmpty ? L10n.tr("In reply to") : L10n.tr("{{name}} wrote", ["name": name])
	}

	/// A draft with nothing missing can be approved.
	public var canApprove: Bool { missing.isEmpty }

	/// The lines above the body, in reading order: To, Cc, Subject, then the kind's own details.
	/// Empty values are left out.
	public var metaRows: [Detail] {
		func line(_ role: String) -> String {
			recipients.filter { $0.role == role }.map(\.displayText).filter { !$0.isEmpty }
				.joined(separator: ", ")
		}
		var rows: [Detail] = []
		let to = line("to"), cc = line("cc")
		if !to.isEmpty { rows.append(Detail(label: L10n.tr("To"), value: to)) }
		if !cc.isEmpty { rows.append(Detail(label: L10n.tr("Cc"), value: cc)) }
		if let subject = subject?.trimmingCharacters(in: .whitespacesAndNewlines), !subject.isEmpty {
			rows.append(Detail(label: L10n.tr("Subject"), value: subject))
		}
		rows.append(contentsOf: details.filter { !$0.value.isEmpty })
		return rows
	}
}

/// A workspace file a card is about: enough to draw its header without a second lookup. The bytes
/// are fetched when the card opens (or at once for a picture).
public struct FileReference: Sendable, Equatable, Hashable, Codable, Identifiable {
	public var id: String
	public var name: String
	public var mimeType: String
	public var sizeBytes: Int

	public init(id: String, name: String, mimeType: String, sizeBytes: Int) {
		self.id = id
		self.name = name
		self.mimeType = mimeType
		self.sizeBytes = sizeBytes
	}
}

extension FileReference {
	/// The short type name on a file card.
	public var kindLabel: String {
		let mime = mimeType.lowercased()
		if mime.hasPrefix("image/") { return L10n.tr("Image") }
		if mime == "text/html" { return L10n.tr("HTML page") }
		if mime == "text/markdown" || name.lowercased().hasSuffix(".md") { return "Markdown" }
		if mime.hasPrefix("text/") { return L10n.tr("Text") }
		return L10n.tr("File")
	}

	public var isImage: Bool { mimeType.lowercased().hasPrefix("image/") }
}
