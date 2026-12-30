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
		#expect(label("linkedin_post") == "Approve post")
		#expect(label("instagram_post") == "Approve post")
		#expect(label("facebook_post") == "Approve post")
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

	@Test("the sent line names who it went to, with the time only when this phone saw it")
	func sentLines() {
		#expect(DraftCardChannel(preview: email()).sentLine() == "Sent to Sarah")
		#expect(DraftCardChannel(preview: email()).sentLine(at: "20:31") == "Sent to Sarah at 20:31")
		#expect(DraftCardChannel(preview: email(to: [.init(role: "to", address: "a@b.dk")])).sentLine() == "Sent to a@b.dk")
		let post = ObjectPreview(kind: "linkedin_post", label: "LinkedIn post", body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: post).sentLine() == "Posted to LinkedIn")
		#expect(DraftCardChannel(preview: post).sentLine(at: "20:31") == "Posted to LinkedIn at 20:31")
		let message = ObjectPreview(
			kind: "linkedin_message", label: "LinkedIn message", recipients: [.init(role: "to", name: "Mette")],
			body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: message).sentLine() == "Sent to Mette on LinkedIn")
	}

	@Test("the card asks once, naming the action and who it goes to")
	func question() {
		#expect(DraftCardChannel(preview: email()).question == "Send this email to Sarah?")
		#expect(DraftCardChannel(preview: email(to: [])).question == "Send this email?")
		let message = ObjectPreview(
			kind: "linkedin_message", label: "LinkedIn message", recipients: [.init(role: "to", name: "Mette")],
			body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: message).question == "Send this message to Mette?")
		let post = ObjectPreview(kind: "linkedin_post", label: "LinkedIn post", body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: post).question == "Approve this LinkedIn post?")
		let instagram = ObjectPreview(kind: "instagram_post", label: "Instagram post", body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: instagram).question == "Approve this Instagram post?")
		let facebook = ObjectPreview(kind: "facebook_post", label: "Facebook post", body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: facebook).question == "Approve this Facebook post?")
		let other = ObjectPreview(kind: "something_new", label: "x", body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: other).question == nil)
	}

	@Test("every kind carries the one rule sentence, and the quiet button says Don't send")
	func ruleAndButtons() {
		for kind in ["email", "linkedin_message", "slack_message", "something_new"] {
			let channel = DraftCardChannel(preview: ObjectPreview(kind: kind, label: "x", body: "b", contentHash: "h"))
			#expect(channel.ruleSentence == "Sending something to other people always asks you first.")
		}
		func post(_ kind: String) -> DraftCardChannel {
			DraftCardChannel(preview: ObjectPreview(kind: kind, label: "x", body: "b", contentHash: "h"))
		}
		#expect(post("linkedin_post").ruleSentence == "Approving posts it to your LinkedIn profile as shown.")
		for kind in ["instagram_post", "facebook_post"] {
			#expect(post(kind).ruleSentence == "Approving says this is final. You publish it yourself.")
		}
		for kind in ["linkedin_post", "instagram_post", "facebook_post"] {
			#expect(post(kind).declineLabel == "Don't post")
			#expect(post(kind).readFullLabel == "Read full post to approve")
			#expect(post(kind).progressLabel == "Approving\u{2026}")
		}
		#expect(post("email").declineLabel == "Don't send")
		#expect(post("email").readFullLabel == "Read full draft to send")
		#expect(post("email").progressLabel == "Sending\u{2026}")
		#expect(DraftCardChannel.overLimitLine(63) == "This is 63 characters over the limit. Shorten it to approve.")
		#expect(DraftCardChannel.dontSendLabel == "Don't send")
		#expect(DraftCardChannel.sendingLabel == "Sending\u{2026}")
		#expect(DraftCardChannel.previewLineLimit == 2)
		#expect(DraftCardChannel.showFullDraftLabel == "Show full draft")
		#expect(DraftCardChannel.hideDraftLabel == "Hide draft")
		#expect(DraftCardChannel.readFullDraftLabel == "Read full draft to send")
	}

	@Test("declined and failed lines say nothing was sent, and the View link matches the kind")
	func outcomes() {
		#expect(DraftCardChannel(preview: email()).declinedLine(at: "20:31") == "Not sent. You declined at 20:31.")
		#expect(DraftCardChannel(preview: email()).declinedLine() == "Not sent. You declined.")
		#expect(DraftCardChannel(preview: email()).failureTitle == "Couldn't send the email")
		#expect(DraftCardChannel(preview: email()).viewLabel == "View email")
		let post = ObjectPreview(kind: "linkedin_post", label: "LinkedIn post", body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: post).failureTitle == "Couldn't post to LinkedIn")
		#expect(DraftCardChannel(preview: post).declinedLine(at: "20:31") == "Not approved. You declined at 20:31.")
		#expect(DraftCardChannel(preview: post).declinedLine() == "Not approved. You declined.")
		let instagram = ObjectPreview(kind: "instagram_post", label: "Instagram post", body: "b", contentHash: "h")
		#expect(DraftCardChannel(preview: instagram).sentLine(at: "20:52") == "Approved at 20:52. You publish it yourself.")
		#expect(DraftCardChannel(preview: instagram).sentLine() == "Approved. You publish it yourself.")
		#expect(DraftCardChannel(preview: instagram).viewLabel == "View post")
		#expect(DraftCardChannel(preview: post).failureLine("Offline", keptChanges: false) == "Offline. Nothing was posted.")
		#expect(DraftCardChannel(preview: post).viewLabel == "View post")
	}

	@Test("the clock reads a 24 hour time in en_GB and follows the calendar's time zone")
	func clock() {
		var calendar = Calendar(identifier: .gregorian)
		calendar.timeZone = TimeZone(identifier: "Europe/Copenhagen")!
		let date = Date(timeIntervalSince1970: 1_764_963_060)  // 2025-12-05 19:31 UTC
		#expect(DraftCardChannel.clock(date, calendar: calendar, locale: Locale(identifier: "en_GB")) == "20:31")
	}

	@Test("a failed send gives the cause, then that nothing was sent, and that changes are kept only when there are some")
	func failure() {
		#expect(
			DraftCardChannel(preview: email()).failureLine("Gmail refused it: the sign-in has expired.", keptChanges: true)
				== "Gmail refused it: the sign-in has expired. Nothing was sent. Your changes are kept.")
		#expect(DraftCardChannel(preview: email()).failureLine("Offline", keptChanges: false) == "Offline. Nothing was sent.")
		#expect(DraftCardChannel(preview: email()).failureLine("  ", keptChanges: false) == "Nothing was sent.")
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
