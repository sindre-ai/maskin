import UIKit
import XCTest

/// MUST-KEEP features of the iPhone app: things a person does that must keep working through any
/// redesign. The list lives in `docs/must-keep-features.md`; every test here is named `testMK<nn>_…`
/// after its row there.
///
/// Rules for this file:
/// - A step that cannot be reached is a FAILURE, never a skip (unlike `ScreenTourTests`).
/// - Do not delete or loosen a test to make a design change pass. If a feature is removed or moved on
///   purpose, change the row in `docs/must-keep-features.md` in the same PR and say so in the PR body.
/// - Assert on what the person sees or does (a button by its label, the screen that opens), not on
///   colours or layout. Looks are the snapshot tests' job.
///
/// What these tests prove, and what they do not: a button exists, and the call or thread screen opens, on
/// DEMO data. They do not prove that a call connects (no microphone, no voice backend) or that data the
/// demo does not contain renders. Buttons are found by accessibility label, so the label is the contract.
///
/// Run: `scripts/run-must-keep.sh` (starts the demo server on a free port, runs these, stops it).
@MainActor
final class MustKeepTests: XCTestCase {
	private static let session =
		#"{"apiKey":"ank_demo","actorId":"00000000-0000-4000-8000-000000000002","name":"Sindre Aasen","email":"sindre@northwind.example","workspaceId":"00000000-0000-4000-8000-000000000001"}"#

	private var app = XCUIApplication()

	override func setUpWithError() throws {
		continueAfterFailure = false
		app = XCUIApplication()
		app.launchEnvironment["MASKIN_DEMO_SESSION"] = Self.session
		app.launch()
		XCTAssertTrue(app.tabBars.buttons["For you"].waitForExistence(timeout: 30), "signed-in shell")
		// The notification sheet covers For you once the feed shows a decision, and swallows the first taps.
		let notNow = app.buttons["Not now"]
		if notNow.waitForExistence(timeout: 10) {
			notNow.tap()
			_ = notNow.waitForNonExistence(timeout: 5)
		}
	}

	// MARK: Helpers

	/// The Chats list row for a chat. A row is one element whose label reads "names, title, preview", so the
	/// title is not a text of its own for group chats; a direct message row still shows its name as a text.
	/// Lists load lazily: scroll if the row is not on screen yet. Leaves a screenshot and tree when it is missing.
	private func chatRow(_ title: String) -> XCUIElement {
		let byText = app.staticTexts[title].firstMatch
		let byLabel = app.descendants(matching: .any).matching(
			NSPredicate(format: "label BEGINSWITH %@ OR label CONTAINS %@", title + ",", ", " + title)
		).firstMatch
		for round in 0..<5 {
			let deadline = Date().addingTimeInterval(round == 0 ? 10 : 2)
			while Date() < deadline {
				if byText.exists { return byText }
				if byLabel.exists { return byLabel }
				Thread.sleep(forTimeInterval: 0.5)
			}
			app.swipeUp()
		}
		dumpScreen("chats-list-missing-\(title.replacingOccurrences(of: " ", with: "-"))")
		return byText
	}

	private func openChat(_ title: String) {
		let tab = app.tabBars.buttons["Chats"]
		XCTAssertTrue(tab.waitForExistence(timeout: 10), "Chats tab")
		tab.tap()
		let row = chatRow(title)
		XCTAssertTrue(row.exists, "chat row '\(title)' in the Chats list")
		row.tap()
	}

	/// A chat with one other person is listed under that person's name, not its title, and more than one chat can
	/// share the name (Chief of Staff). Find its row by the name plus the last message shown as the preview.
	/// Scrolls if the row is not on screen yet; leaves a screenshot and tree when it is missing.
	private func openChat(with name: String, preview: String) {
		let tab = app.tabBars.buttons["Chats"]
		XCTAssertTrue(tab.waitForExistence(timeout: 10), "Chats tab")
		tab.tap()
		let row = app.descendants(matching: .any).matching(
			NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", name, preview)
		).firstMatch
		for round in 0..<5 where !row.exists {
			_ = row.waitForExistence(timeout: round == 0 ? 10 : 2)
			if !row.exists { app.swipeUp() }
		}
		if !row.exists { dumpScreen("chats-list-missing-\(preview.prefix(12).replacingOccurrences(of: " ", with: "-"))") }
		XCTAssertTrue(row.exists, "chat row for \(name) showing '\(preview)' in the Chats list")
		row.tap()
	}

	/// The in-call screen: only a call has End call and Minimise call. In the demo the call never connects
	/// (no microphone or voice backend: the status line reads "Couldn't connect the call"), so this proves
	/// the call screen opens, not that a call works.
	private func assertLiveCallScreen(_ what: String, file: StaticString = #filePath, line: UInt = #line) {
		let end = app.buttons["End call"].firstMatch
		if !end.waitForExistence(timeout: 15) { dumpScreen("call-screen-missing") }
		XCTAssertTrue(end.exists, "\(what): the live call screen (End call button) opens", file: file, line: line)
		XCTAssertTrue(
			app.buttons["Minimise call"].firstMatch.waitForExistence(timeout: 5),
			"\(what): the call card (Minimise call button) shows", file: file, line: line)
	}

	/// Leaves evidence of what the screen showed when a step fails: element tree and a screenshot.
	private func dumpScreen(_ name: String) {
		let dir = ProcessInfo.processInfo.environment["MUSTKEEP_DUMP_DIR"] ?? NSTemporaryDirectory()
		try? app.debugDescription.write(toFile: "\(dir)/\(name)-tree.txt", atomically: true, encoding: .utf8)
		try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
	}

	// MARK: MK-01 Live briefing from For you

	/// For you → Live button in the top bar → the live call with the Chief of Staff.
	func testMK01_LiveBriefingFromForYou() throws {
		let live = app.buttons["Live briefing"].firstMatch
		XCTAssertTrue(live.waitForExistence(timeout: 10), "For you shows a 'Live briefing' button in the top bar")
		live.tap()
		assertLiveCallScreen("Live briefing from For you")
	}

	// MARK: MK-21 Minimise the call to the bar and open it again

	/// The call opens full screen. Minimise call folds it to the bar above the chat (Open call is on the
	/// bar); Open call brings the full-screen call back. Proves the two states and the buttons between
	/// them, not that a call connects.
	func testMK21_MinimiseAndOpenTheCall() throws {
		let live = app.buttons["Live briefing"].firstMatch
		XCTAssertTrue(live.waitForExistence(timeout: 10), "For you shows a 'Live briefing' button in the top bar")
		live.tap()
		assertLiveCallScreen("Live briefing from For you")
		app.buttons["Minimise call"].firstMatch.tap()
		let open = app.buttons["Open call"].firstMatch
		if !open.waitForExistence(timeout: 10) { dumpScreen("mk21-no-bar") }
		XCTAssertTrue(open.exists, "minimised, the call is a bar with an Open call button")
		open.tap()
		assertLiveCallScreen("Open call on the bar")
	}

	// MARK: MK-05 A long draft card opens in a chat without freezing

	/// Priya Rao chat (not an agent chat, so a Live call record cannot fold it into a call card): a message links an email draft. The one-card draft is open as it arrives, and its Send button must be
	/// there (the screen stays responsive); Show full draft then opens the long text. Scrolling up must
	/// offer Jump to latest, which works. A button that took room in the bottom inset once made opening
	/// a long card loop forever and froze the app.
	func testMK05_LongDraftCardOpensInChat() throws {
		openChat("Priya Rao")
		let notNow = app.buttons["Not now"]
		if notNow.waitForExistence(timeout: 8) { notNow.tap() }
		// The card is open on arrival and asks its question as the card's label (there is no folded head to tap).
		let card = app.descendants(matching: .any)
			.matching(NSPredicate(format: "label CONTAINS 'Send this email'")).firstMatch
		if !card.waitForExistence(timeout: 20) { dumpScreen("mk05-nocard") }
		XCTAssertTrue(card.exists, "the chat shows the email draft card")
		// The one primary button names the action: Read full draft to send while the text is cut, Send email once it is open.
		let send = app.buttons.matching(
			NSPredicate(format: "label BEGINSWITH 'Read full draft' OR label BEGINSWITH 'Send email'")
		).firstMatch
		if !send.waitForExistence(timeout: 15) { dumpScreen("mk05-frozen") }
		XCTAssertTrue(send.exists, "the open card shows its Send button, so the screen did not freeze")
		// The card shows the first lines of the draft; Show full draft makes it the long card this row is about.
		let showFull = app.buttons["Show full draft"].firstMatch
		if showFull.waitForExistence(timeout: 5) { showFull.tap() }
		XCTAssertTrue(
			app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Send email'")).firstMatch
				.waitForExistence(timeout: 5),
			"with the whole draft open, Send email is offered")
		// Jump to latest shows once the chat is more than 420pt from the bottom. Three swipes land close to
		// that line on this chat, so on a slow runner they sometimes stop short: swipe until it shows.
		let jump = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Jump to latest'")).firstMatch
		for _ in 0..<8 {
			app.swipeDown()
			if jump.waitForExistence(timeout: 2) { break }
		}
		if !jump.exists { dumpScreen("mk05-no-jump") }
		XCTAssertTrue(jump.waitForExistence(timeout: 10), "scrolled up, the chat offers Jump to latest")
		jump.tap()
		XCTAssertTrue(jump.waitForNonExistence(timeout: 10), "Jump to latest takes the chat to the bottom, and the button goes away")
	}

	// MARK: MK-02 Live with an agent from its chat

	/// Chats → an agent chat → a Live button → the live call. The chat header has no Live button (spec P). In a
	/// chat with an agent the call starts from the black 'Live' disc beside dictation in the composer; in a flow
	/// room (no dictation) from the 'Live conversation' row of the + menu. The test looks for the 'Live' button
	/// first and falls back to the + menu row, so either place passes. Two chats: the Chief of Staff (one
	/// agent) and Outreach (a room with several), which take different paths in the app.
	private func assertLiveFromChat(_ chat: String) {
		openChat(chat)
		var live = app.buttons["Live"].firstMatch
		if !live.waitForExistence(timeout: 10) {
			let attach = app.buttons["Attach"].firstMatch
			if attach.waitForExistence(timeout: 5) { attach.tap() }
			live = app.buttons["Live conversation"].firstMatch
		}
		if !live.waitForExistence(timeout: 10) { dumpScreen("mk02-\(chat)") }
		XCTAssertTrue(live.exists, "the '\(chat)' chat offers a Live button (header, or the + menu)")
		live.tap()
		assertLiveCallScreen("Live from the '\(chat)' chat")
	}

	func testMK02a_LiveWithChiefOfStaffFromChat() throws { assertLiveFromChat("Chief of Staff") }

	func testMK02b_LiveWithAgentRoomFromChat() throws { assertLiveFromChat("Outreach") }

	// MARK: MK-03 Reply in a thread

	/// Long-press a message → Reply in thread → the thread opens with a reply field.
	///
	/// Uses the Priya Rao chat, not an agent chat: the Live tests leave call records on the device that
	/// wrap an agent chat's messages in a call card, and a card's menu is only Copy and Share.
	func testMK03_ReplyInThread() throws {
		openChat("Priya Rao")
		let message = app.descendants(matching: .any)
			.matching(NSPredicate(format: "label CONTAINS 'I can review the Northwind draft'")).firstMatch
		if !message.waitForExistence(timeout: 15) {
			// Leave evidence: what the screen actually showed.
			let dir = ProcessInfo.processInfo.environment["MUSTKEEP_DUMP_DIR"] ?? NSTemporaryDirectory()
			try? app.debugDescription.write(toFile: "\(dir)/mk03-tree.txt", atomically: true, encoding: .utf8)
			try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/mk03.png"))
			XCTFail("the chat's messages load (screen dumped to \(dir))")
		}
		message.press(forDuration: 1.0)
		let item = app.buttons["Reply in thread"].firstMatch
		if !item.waitForExistence(timeout: 5) { dumpScreen("mk03-menu") }
		XCTAssertTrue(item.exists, "a message's menu offers 'Reply in thread'")
		item.tap()
		// The thread's composer reads "Reply in thread" (its placeholder is its label), and is a text view or a text field.
		let kinds = [XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue]
		let field = app.descendants(matching: .any).matching(
			NSPredicate(format: "(elementType == %d OR elementType == %d) AND label BEGINSWITH 'Reply in thread'", kinds[0], kinds[1])
		).firstMatch
		if !field.waitForExistence(timeout: 10) { dumpScreen("mk03-thread") }
		XCTAssertTrue(field.exists, "the thread screen opens with a Reply field")
	}

	// MARK: MK-03b Select text from the message menu

	/// Long-press a message → Select text → the sheet with the words opens.
	func testMK03b_SelectText() throws {
		openChat("Priya Rao")
		let message = app.descendants(matching: .any)
			.matching(NSPredicate(format: "label CONTAINS 'I can review the Northwind draft'")).firstMatch
		XCTAssertTrue(message.waitForExistence(timeout: 15), "the chat's messages load")
		message.press(forDuration: 1.0)
		let item = app.buttons["Select text"].firstMatch
		if !item.waitForExistence(timeout: 5) { dumpScreen("mk03b-menu") }
		XCTAssertTrue(item.exists, "a message's menu offers 'Select text'")
		item.tap()
		XCTAssertTrue(app.buttons["Done"].firstMatch.waitForExistence(timeout: 5), "the Select text sheet opens")
	}

	/// Saves a picture of the open message menu in light and dark mode (into MUSTKEEP_DUMP_DIR, which the
	/// workflow uploads), so the menu's looks can be checked without a device.
	func testMK03c_MenuPicturesLightAndDark() throws {
		for style in ["Light", "Dark"] {
			if style == "Dark" {
				app.terminate()
				app = XCUIApplication()
				app.launchEnvironment["MASKIN_DEMO_SESSION"] = Self.session
				// The app follows the device unless the account menu chose a look; that choice is this default.
				app.launchArguments = ["-maskin.appearance", "dark"]
				app.launch()
				XCTAssertTrue(app.tabBars.buttons["For you"].waitForExistence(timeout: 30), "signed-in shell")
				dismissNotNow()
			}
			openChat("Priya Rao")
			let message = app.descendants(matching: .any)
				.matching(NSPredicate(format: "label CONTAINS 'I can review the Northwind draft'")).firstMatch
			XCTAssertTrue(message.waitForExistence(timeout: 15), "the chat's messages load (\(style))")
			message.press(forDuration: 1.0)
			XCTAssertTrue(app.buttons["Reply in thread"].firstMatch.waitForExistence(timeout: 5), "the menu opens (\(style))")
			sleep(1)
			dumpScreen("mk03c-menu-\(style.lowercased())")
		}
	}

	// MARK: MK-04 A thread with replies

	/// Priya Rao chat: a message with two replies shows "2 replies", the replies stay out of the main
	/// timeline, and tapping the pill opens the thread with both replies. The demo data has one such
	/// thread (`fixtures.mjs`, room 302).
	func testMK04_ThreadWithRepliesOpens() throws {
		openChat("Priya Rao")
		func any(_ text: String) -> XCUIElement {
			app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
		}
		XCTAssertTrue(any("Can you also check the pricing page?").waitForExistence(timeout: 15), "the root message shows")
		let pill = app.buttons.matching(NSPredicate(format: "label CONTAINS '2 replies'")).firstMatch
		if !pill.waitForExistence(timeout: 5) { dumpScreen("mk04-timeline") }
		XCTAssertTrue(pill.exists, "the root shows a '2 replies' pill")
		XCTAssertFalse(
			any("the pricing page looks right").exists, "replies are not shown in the main timeline")
		pill.tap()
		XCTAssertTrue(
			any("the pricing page looks right").waitForExistence(timeout: 10), "the thread shows the first reply")
		XCTAssertTrue(any("I will ship it today").waitForExistence(timeout: 5), "the thread shows the second reply")
	}

	// MARK: Helpers for MK-06 to MK-09

	/// Closes the notification pre-prompt if it shows over a chat; it would swallow the first tap.
	/// The Webinars chat holds cards with their own "Not now" buttons, so the label alone matches two buttons: only
	/// act while the notification sheet's headline shows, and tap the button that can be tapped.
	private func dismissNotNow() {
		let headline = app.staticTexts["Get told when an agent needs a decision"]
		guard headline.waitForExistence(timeout: 3) else { return }
		app.buttons.matching(NSPredicate(format: "label == 'Not now'")).allElementsBoundByIndex.last { $0.isHittable }?.tap()
	}

	/// The message field of the open chat (its accessibility label is the placeholder, "Message {name}").
	private func composerField() -> XCUIElement {
		let kinds = [XCUIElement.ElementType.textField.rawValue, XCUIElement.ElementType.textView.rawValue]
		return app.descendants(matching: .any).matching(
			NSPredicate(format: "(elementType == %d OR elementType == %d) AND label BEGINSWITH 'Message'", kinds[0], kinds[1])
		).firstMatch
	}

	/// Anything on screen with exactly this label (a menu row can be a button or a menu item).
	private func element(labelled label: String) -> XCUIElement {
		app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
	}

	/// A picture on the system clipboard, made here so the tests need no fixture file.
	private func putImageOnClipboard() {
		let size = CGSize(width: 40, height: 40)
		UIPasteboard.general.image = UIGraphicsImageRenderer(size: size).image { context in
			UIColor.systemOrange.setFill()
			context.fill(CGRect(origin: .zero, size: size))
		}
	}

	/// A one-page PDF on the system clipboard, as a file item with no text beside it.
	private func putPDFOnClipboard() {
		let data = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 200, height: 200)).pdfData { context in
			context.beginPage()
			"Statement".draw(at: CGPoint(x: 20, y: 20), withAttributes: nil)
		}
		UIPasteboard.general.setData(data, forPasteboardType: "com.adobe.pdf")
	}

	/// Long-presses the message field until its edit menu shows Paste (the first press can only focus the
	/// field, so it tries a few times). Returns the Paste item; it may not exist, the caller asserts.
	private func fieldMenuPaste(_ field: XCUIElement, dump name: String) -> XCUIElement {
		let paste = element(labelled: "Paste")
		for _ in 0..<3 where !paste.exists {
			field.press(forDuration: 1.0)
			_ = paste.waitForExistence(timeout: 3)
		}
		if !paste.exists { dumpScreen(name) }
		return paste
	}

	/// Taps Paste in the field's edit menu. Paste from another process (the test) makes iOS ask "Allow
	/// Paste": answer it.
	private func pasteIntoField(_ field: XCUIElement) {
		let paste = fieldMenuPaste(field, dump: "mk09-paste-menu")
		XCTAssertTrue(paste.exists, "the message field's menu offers Paste")
		paste.tap()
		let allow = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Allow Paste"]
		if allow.waitForExistence(timeout: 3) { allow.tap() }
	}

	// MARK: MK-06 Search finds a chat, and a long-press on the result shows its menu

	/// For you → Account → Search, type a chat's name, long-press the chat in the results: the same menu
	/// as the Chats list (Pin, Archive, Delete). A result that shows no menu is the bug this row keeps out.
	func testMK06_SearchResultLongPressMenu() throws {
		let account = app.buttons["Account"].firstMatch
		XCTAssertTrue(account.waitForExistence(timeout: 10), "For you shows the Account button")
		account.tap()
		XCTAssertTrue(app.staticTexts["Profile"].waitForExistence(timeout: 10), "the profile sheet opens")
		// The screen under the sheet may have a Search button of its own (it is not hittable): take the sheet's.
		// (isHittable is not a predicate key, so filter the matches in code.)
		func hittableSearch() -> XCUIElement? {
			app.buttons.matching(NSPredicate(format: "label == 'Search'")).allElementsBoundByIndex.first { $0.isHittable }
		}
		for _ in 0..<4 where hittableSearch() == nil { app.swipeUp() }
		if hittableSearch() == nil { dumpScreen("mk06-search-row") }
		let searchRow = hittableSearch()
		XCTAssertNotNil(searchRow, "the profile sheet offers Search")
		searchRow?.tap()
		let field = app.searchFields.firstMatch
		XCTAssertTrue(field.waitForExistence(timeout: 10), "Search opens with a search field")
		field.tap()
		field.typeText("Priya")
		let result = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Priya Rao'")).firstMatch
		if !result.waitForExistence(timeout: 15) { dumpScreen("mk06-results") }
		XCTAssertTrue(result.exists, "searching 'Priya' finds the Priya Rao chat")
		// The menu needs the chat list behind it, which loads after the results show: press again if it is not there yet.
		let pin = element(labelled: "Pin")
		for _ in 0..<4 where !pin.exists {
			result.press(forDuration: 1.2)
			_ = pin.waitForExistence(timeout: 3)
		}
		if !pin.exists { dumpScreen("mk06-menu") }
		XCTAssertTrue(pin.exists, "a long-press on the chat result shows its menu (Pin)")
		XCTAssertTrue(element(labelled: "Archive").exists, "the menu offers Archive")
		XCTAssertTrue(element(labelled: "Delete").exists, "the menu offers Delete")
	}

	// MARK: MK-07 The composer offers Paste when a picture is on the clipboard

	/// MK-07a: long-press in the message field with a picture on the clipboard: the system menu offers Paste.
	/// What Paste then does is MK-07c; text paste is MK-07d and MK-09.
	func testMK07a_FieldMenuOffersPasteForImage() throws {
		putImageOnClipboard()
		openChat("Priya Rao")
		dismissNotNow()
		let field = composerField()
		XCTAssertTrue(field.waitForExistence(timeout: 15), "the chat shows its message field")
		field.tap()
		let paste = fieldMenuPaste(field, dump: "mk07a-menu")
		// Say what the menu did offer, so the log tells the app from the test if this ever flips.
		let offered = (app.menuItems.allElementsBoundByIndex + app.menus.buttons.allElementsBoundByIndex).map(\.label)
		XCTAssertTrue(
			paste.exists,
			"with a picture on the clipboard, the message field's menu offers Paste (the menu showed: \(offered))")
	}

	/// MK-07b: the + menu lists "Paste image" while the clipboard holds a picture.
	func testMK07b_AttachMenuOffersPasteImage() throws {
		putImageOnClipboard()
		openChat("Priya Rao")
		dismissNotNow()
		let attach = app.buttons["Attach"].firstMatch
		XCTAssertTrue(attach.waitForExistence(timeout: 15), "the chat shows the Attach (+) button")
		attach.tap()
		let row = element(labelled: "Paste image")
		if !row.waitForExistence(timeout: 5) { dumpScreen("mk07b-menu") }
		XCTAssertTrue(row.exists, "with a picture on the clipboard, the + menu offers 'Paste image'")
	}

	/// MK-07c: Paste in the field's menu with a picture on the clipboard adds the picture as a chip (its Remove
	/// button shows). The keyboard's "Paste from Screenshots" suggestion uses the same paste handling, but a test
	/// cannot tap it, so that path is checked by hand on a phone.
	func testMK07c_FieldPasteAddsImageChip() throws {
		putImageOnClipboard()
		openChat("Priya Rao")
		dismissNotNow()
		let field = composerField()
		XCTAssertTrue(field.waitForExistence(timeout: 15), "the chat shows its message field")
		field.tap()
		pasteIntoField(field)
		let chip = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Remove '")).firstMatch
		if !chip.waitForExistence(timeout: 15) { dumpScreen("mk07c-chip") }
		XCTAssertTrue(chip.exists, "the pasted picture shows as a chip in the composer")
	}

	/// MK-07e: Paste in the field's menu with a PDF on the clipboard adds the file as a chip (its Remove button shows).
	/// The keyboard's "Paste from <app>" suggestion uses the same paste handling, so that is checked by hand.
	func testMK07e_FieldPasteAddsFileChip() throws {
		putPDFOnClipboard()
		openChat("Priya Rao")
		dismissNotNow()
		let field = composerField()
		XCTAssertTrue(field.waitForExistence(timeout: 15), "the chat shows its message field")
		field.tap()
		pasteIntoField(field)
		let chip = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Remove '")).firstMatch
		if !chip.waitForExistence(timeout: 15) { dumpScreen("mk07e-chip") }
		XCTAssertTrue(chip.exists, "the pasted PDF shows as a chip in the composer")
	}

	/// MK-07d: Paste in the field's menu with text on the clipboard puts the words in the field and adds no chip.
	func testMK07d_TextPasteStaysText() throws {
		let words = "Pasted by the must keep test"
		UIPasteboard.general.string = words
		openChat("Priya Rao")
		dismissNotNow()
		let field = composerField()
		XCTAssertTrue(field.waitForExistence(timeout: 15), "the chat shows its message field")
		field.tap()
		pasteIntoField(field)
		let pasted = app.descendants(matching: .any).matching(
			NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", words, words)
		).firstMatch
		if !pasted.waitForExistence(timeout: 10) { dumpScreen("mk07d-text") }
		XCTAssertTrue(pasted.exists, "the pasted words show in the message field")
		XCTAssertFalse(
			app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Remove '")).firstMatch.exists,
			"a text paste adds no chip")
	}

	// MARK: MK-08 Type a message and send it

	/// Webinars chat (sending changes the chat, and the other rows rely on the Priya Rao and Live chats staying
	/// as they are): type a line, tap Send, and the line shows in the chat. The demo server keeps what it was sent.
	func testMK08_TypeAndSendShowsMessage() throws {
		openChat(with: "Chief of Staff", preview: "Signups are at 210")
		dismissNotNow()
		let field = composerField()
		XCTAssertTrue(field.waitForExistence(timeout: 15), "the chat shows its message field")
		field.tap()
		let line = "Sent by the must keep test \(Int(Date().timeIntervalSince1970) % 100_000)"
		field.typeText(line)
		let send = app.buttons["Send"].firstMatch
		XCTAssertTrue(send.waitForExistence(timeout: 5), "typing a line shows the Send button")
		send.tap()
		let sent = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", line)).firstMatch
		if !sent.waitForExistence(timeout: 20) { dumpScreen("mk08-sent") }
		XCTAssertTrue(sent.exists, "the sent line shows in the chat")
	}

	// MARK: MK-09 A message over 8000 characters goes as a file

	/// Paste 8,200 characters, see the notice that it will go as a file, send it: the chat shows the short
	/// message that points at the attached file. The text is pasted because typing 8,000 characters takes minutes.
	func testMK09_LongMessageSendsAsFile() throws {
		UIPasteboard.general.string = String(repeating: "Long message words. ", count: 410)
		openChat(with: "Chief of Staff", preview: "Signups are at 210")
		dismissNotNow()
		let field = composerField()
		XCTAssertTrue(field.waitForExistence(timeout: 15), "the chat shows its message field")
		field.tap()
		pasteIntoField(field)
		let notice = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Over 8,000 characters'")).firstMatch
		if !notice.waitForExistence(timeout: 10) { dumpScreen("mk09-notice") }
		XCTAssertTrue(notice.exists, "over 8,000 characters the composer says the message will be attached as a file")
		let send = app.buttons["Send"].firstMatch
		XCTAssertTrue(send.waitForExistence(timeout: 5), "Send is on for a long message")
		send.tap()
		let sent = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'is attached as message-'")).firstMatch
		if !sent.waitForExistence(timeout: 30) { dumpScreen("mk09-sent") }
		XCTAssertTrue(sent.exists, "the chat shows the short message that points at the attached file")
	}

	/// Paste a long text, open the full-screen view from the bar, close it (the text stays in the bar), open it
	/// again and send from there: the view closes and the chat shows the message.
	func testMK09b_FullScreenComposerOpensClosesAndSends() throws {
		UIPasteboard.general.string = String(repeating: "Long message words. ", count: 410)
		openChat(with: "Chief of Staff", preview: "Signups are at 210")
		dismissNotNow()
		let field = composerField()
		XCTAssertTrue(field.waitForExistence(timeout: 15), "the chat shows its message field")
		field.tap()
		pasteIntoField(field)
		let expand = app.buttons["Expand to full screen"].firstMatch
		XCTAssertTrue(expand.waitForExistence(timeout: 10), "a long text shows the expand control in the bar")
		expand.tap()
		let close = app.buttons["Close"].firstMatch
		XCTAssertTrue(close.waitForExistence(timeout: 10), "the full-screen view opens with a Close button")
		close.tap()
		XCTAssertTrue(expand.waitForExistence(timeout: 10), "closing returns to the bar with the text still in it")
		expand.tap()
		let send = app.buttons["Send message"].firstMatch
		XCTAssertTrue(send.waitForExistence(timeout: 10), "the full-screen view has its own Send")
		send.tap()
		let sent = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'is attached as message-'")).firstMatch
		if !sent.waitForExistence(timeout: 30) { dumpScreen("mk09b-sent") }
		XCTAssertTrue(sent.exists, "sending from the full-screen view shows the message in the chat")
	}
}
