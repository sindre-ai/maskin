import Foundation
import Testing

@testable import MaskinCore

/// Reports progress out of order, then holds the upload open so the chip can be read mid-way.
private actor ProgressUploader: ChatFileUploading {
	private var gate: CheckedContinuation<Void, Never>?

	func release() {
		gate?.resume()
		gate = nil
	}

	func upload(name: String, mimeType: String, data: Data) async throws -> ChatAttachmentRef {
		ChatAttachmentRef(fileID: "plain", name: name, mimeType: mimeType, sizeBytes: data.count)
	}

	func upload(name: String, mimeType: String, data: Data, progress: @escaping ChatUploadProgress) async throws
		-> ChatAttachmentRef
	{
		progress(0.5)
		progress(0.3)
		await withCheckedContinuation { gate = $0 }
		return ChatAttachmentRef(fileID: "with-progress", name: name, mimeType: mimeType, sizeBytes: data.count)
	}
}

@Suite("Upload progress on the composer chip")
@MainActor
struct ChatUploadProgressTests {
	@Test("the chip follows what the uploader reports and never moves back")
	func chipFollowsUploader() async {
		let uploader = ProgressUploader()
		let m = ChatComposerModel(uploader: uploader, selfActorID: "me")
		m.attach(name: "a.png", mimeType: "image/png") {
			PreparedChatFile(name: "a.png", mimeType: "image/png", data: Data(count: 10))
		}
		#expect(m.attachments.first?.uploadLabel == "Preparing…")
		#expect(await eventually { m.attachments.first?.progress == 0.5 })
		#expect(m.attachments.first?.percent == 50)
		#expect(m.attachments.first?.uploadLabel == "50%")
		await uploader.release()
		#expect(await eventually { m.attachments.first?.ref?.fileID == "with-progress" })
	}

	@Test("an uploader that cannot measure still lands, via the default that reports the end")
	func defaultReportsTheEnd() async throws {
		struct Plain: ChatFileUploading {
			func upload(name: String, mimeType: String, data: Data) async throws -> ChatAttachmentRef {
				ChatAttachmentRef(fileID: "p", name: name, mimeType: mimeType, sizeBytes: data.count)
			}
		}
		let seen = Seen()
		let ref = try await Plain().upload(name: "a", mimeType: "text/plain", data: Data(), progress: { seen.add($0) })
		#expect(ref.fileID == "p")
		#expect(seen.values == [1])
	}

	@Test("bytes sent out of bytes expected become a share between 0 and 1")
	func sendDelegate() {
		let seen = Seen()
		let delegate = UploadSendProgress { seen.add($0) }
		let task = URLSession.shared.dataTask(with: URL(string: "https://api.test")!)
		delegate.urlSession(.shared, task: task, didSendBodyData: 10, totalBytesSent: 25, totalBytesExpectedToSend: 100)
		delegate.urlSession(.shared, task: task, didSendBodyData: 10, totalBytesSent: 130, totalBytesExpectedToSend: 100)
		delegate.urlSession(.shared, task: task, didSendBodyData: 0, totalBytesSent: 0, totalBytesExpectedToSend: -1)
		#expect(seen.values == [0.25, 1])
	}
}

private final class Seen: @unchecked Sendable {
	private let lock = NSLock()
	private var all: [Double] = []
	func add(_ value: Double) { lock.withLock { all.append(value) } }
	var values: [Double] { lock.withLock { all } }
}
