import Foundation
import Testing

@testable import MaskinCore

@Suite("Draft card channel")
struct DraftCardChannelTests {
	private func email(
		to: [ObjectPreview.Recipient] = [.init(role: "to", name: "Sarah", address: "sarah@example.com")],
		subject: String? = "Following up", details: [ObjectPreview.Detail] = []
	) -> ObjectPreview {
		ObjectPreview(
			kind: "email", label: "Email", recipients: to, subject: subject, details: details, body: "Hi Sarah",
			contentHash: "h1")
	}

	@Test("the Send button names the action for every channel")
	func sendLabels() {
		func label(_ kind: String) -> String {
			DraftCardChannel(preview: ObjectPreview(kind: kind, label: "x", body: "b", contentHash: "h")).sendLabel
		}
		#expect(label("email") == "Send email")
		#expect(label("linkedin_message") == "Send message")
		#expect(label("linkedin_connection_request") == "Send message")
		#expect(label("linkedin_post") == "Post to LinkedIn")
		#expect(label("slack_message") == "Send message")
		#expect(label("something_new") == "Send")
	}

	@Test("an email frame shows To, From and Subject, and leaves out the From the draft does not carry")
	func emailRows() {
		let withFrom = DraftCardChannel(
			preview: email(details: [.init(label: "From", value: "magnus@example.com")]))
		#expect(
			withFrom.rows.map(\.label) == ["To", "From", "Subject"])
		#expect(withFrom.rows.first?.value == "Sarah <sarah@example.com>")
		let without = DraftCardChannel(preview: email())
		#expect(without.rows.map(\.label) == ["To", "Subject"])
		let noSubject = DraftCardChannel(preview: email(subject: nil))
		#expect(noSubject.rows.map(\.label) == ["To"])
	}

	@Test("a Cc stays visible so nobody is copied unseen")
	func ccRow() {
		let cc = email(to: [
			.init(role: "to", name: "Sarah", address: "sarah@example.com"),
			.init(role: "cc", name: nil, address: "boss@example.com"),
		])
		#expect(DraftCardChannel(preview: cc).rows.map(\.label) == ["To", "Cc", "Subject"])
	}

	@Test("a message with nobody to go to reads No recipient in the error colour and turns Send off")
	func noRecipient() {
		let channel = DraftCardChannel(preview: email(to: []), agentName: "Meeting Manager")
		#expect(channel.hasNoRecipient)
		#expect(channel.rows[0] == DraftCardChannel.Row(label: "To", value: "No recipient", isError: true))
		#expect(channel.noRecipientLine == "Add a recipient to send. Ask Meeting Manager in the chat.")
		#expect(!DraftCardChannel(preview: email()).hasNoRecipient)
		let post = ObjectPreview(kind: "linkedin_post", label: "LinkedIn post", body: "b", contentHash: "h")
		#expect(!DraftCardChannel(preview: post).hasNoRecipient)
	}

	@Test("a LinkedIn message shows To and From, a post shows the profile line only")
	func linkedinRows() {
		let message = ObjectPreview(
			kind: "linkedin_message", label: "LinkedIn message",
			recipients: [.init(role: "to", name: "Mette Holm")],
			details: [.init(label: "Posting as", value: "Magnus")], body: "Hi", contentHash: "h")
		#expect(DraftCardChannel(preview: message).rows.map(\.label) == ["To", "From"])
		let post = ObjectPreview(
			kind: "linkedin_post", label: "LinkedIn post", details: [.init(label: "Posting as", value: "Magnus")],
			body: "Post", contentHash: "h")
		#expect(DraftCardChannel(preview: post).rows == [.init(label: "Posting as", value: "Magnus")])
	}

	@Test("a Slack message shows the channel and the agent, with the agent and workspace line under the text")
	func slack() {
		let preview = ObjectPreview(
			kind: "slack_message", label: "Slack message", details: [.init(label: "Channel", value: "#launch")],
			body: "*Shipped*", contentHash: "h")
		let channel = DraftCardChannel(preview: preview, agentName: "Relay")
		#expect(channel.rows == [.init(label: "To", value: "#launch"), .init(label: "As", value: "Relay")])
		#expect(channel.attribution(workspaceName: "Meshfirm") == "Relay · Meshfirm")
		#expect(channel.attribution(workspaceName: nil) == "Relay")
		#expect(DraftCardChannel(preview: email()).attribution(workspaceName: "Meshfirm") == nil)
		let noChannel = DraftCardChannel(
			preview: ObjectPreview(kind: "slack_message", label: "Slack message", body: "b", contentHash: "h"))
		#expect(noChannel.hasNoRecipient)
	}

	@Test("the sent line names who it went to")
	func sentLines() {
		#expect(DraftCardChannel(preview: email()).sentLine == "Sent to Sarah")
		#expect(DraftCardChannel(preview: email(to: [.init(role: "to", address: "a@b.dk")])).sentLine == "Sent to a@b.dk")
		let post = ObjectPreview(kind: "linkedin_post", label: "LinkedIn post", body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: post).sentLine == "Posted to your LinkedIn profile")
		let message = ObjectPreview(
			kind: "linkedin_message", label: "LinkedIn message", recipients: [.init(role: "to", name: "Mette")],
			body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: message).sentLine == "Sent to Mette on LinkedIn")
	}

	@Test("a failed send says nothing was sent, and that the changes are kept only when there are some")
	func failure() {
		#expect(
			DraftCardChannel.failureLine("your address is not connected.", keptChanges: true)
				== "Could not send: your address is not connected. Nothing was sent. Your changes are kept.")
		#expect(
			DraftCardChannel.failureLine("Offline", keptChanges: false) == "Could not send: Offline. Nothing was sent.")
		#expect(DraftCardChannel.failureLine("  ", keptChanges: false) == "Could not send. Nothing was sent.")
	}

	@Test("a draft without text or an email without a subject cannot be sent, and says why")
	func blocked() {
		let channel = DraftCardChannel(preview: email(), agentName: "Relay")
		#expect(channel.blockedLine(body: "Hi", subject: "Hello") == nil)
		#expect(channel.blockedLine(body: "  ", subject: "Hello") == "Add some text to send.")
		#expect(
			channel.blockedLine(body: "Hi", subject: nil) == "Add a subject to send. Ask Relay in the chat.")
	}
}

@Suite("Draft question rule")
struct DraftQuestionRuleTests {
	private func question(_ labels: [String], multi: Bool = false) -> ChatQuestionItem {
		ChatQuestionItem(
			index: 0, header: "Send", question: "Send this?", multiSelect: multi,
			options: labels.map { .init(label: $0) })
	}

	@Test("Send as written, I will edit first and Hold are only the card's own buttons")
	func onlyApproval() {
		#expect(
			DraftQuestionRule.isOnlyApproval([question(["Send as written", "I will edit first", "Hold"])]))
		#expect(DraftQuestionRule.isOnlyApproval([question(["Approve (Recommended)", "Skip"])]))
		#expect(DraftQuestionRule.isOnlyApproval([question(["Yes, send it", "Not now"])]))
	}

	@Test("a choice beyond Send, Edit and Skip keeps the question")
	func moreThanApproval() {
		#expect(!DraftQuestionRule.isOnlyApproval([question(["Send to sarah@slum.nu", "Send to sarah@example.com"])]))
		#expect(!DraftQuestionRule.isOnlyApproval([question(["Send now", "Send tomorrow at 9"])]))
		#expect(!DraftQuestionRule.isOnlyApproval([question(["Send", "Skip"]), question(["Which channel?"])]))
		#expect(!DraftQuestionRule.isOnlyApproval([question(["Send", "Skip"], multi: true)]))
		#expect(!DraftQuestionRule.isOnlyApproval([]))
		#expect(!DraftQuestionRule.isOnlyApproval([question([])]))
	}

	@Test("a channel choice such as Send as email or Send as message keeps the question")
	func channelChoice() {
		#expect(!DraftQuestionRule.isOnlyApproval([question(["Send as email", "Send as message"])]))
		#expect(!DraftQuestionRule.isOnlyApproval([question(["Send as written", "Send as email"])]))
		#expect(!DraftQuestionRule.isOnlyApproval([question(["Reply", "Skip"])]))
	}
}
