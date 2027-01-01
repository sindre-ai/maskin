# Must-keep features (iPhone app)

Things a person does in the app that must keep working through every redesign. Each row has a UI
test named `testMK<nn>_…` in `Apps/MaskinUITests/MustKeepTests.swift` (MK-01 to MK-09) or
`Apps/MaskinUITests/MustKeepMoreTests.swift` (MK-10 and up). MK-26 is the one row with a unit test
(`Tests/MaskinCoreTests/DeepLinks/HomeScreenQuickActionTests.swift`), because no UI test can press the Home Screen icon.
The protected rules these rows hold up are listed in `invariants.md`.

## What these tests prove, and what they do not

They prove that a button exists and that the call or thread screen opens, **on demo data**. They do
not prove that a call connects (no microphone, no voice backend), or that data the demo does not
contain renders. A row passing is necessary, not sufficient. Each row below states its own limit.

## Rules

1. **Run them before opening a design PR, and paste the result in the PR body.** The "Apple must-keep UI tests"
   workflow runs them on a hosted Mac when a PR changes the iPhone app code (`Apps/Maskin`, `Sources`,
   `project.yml`), the tests, the demo server or the script, and **every night at 04:30 UTC on main**. It is not a
   required check (a required check with path filters blocks every PR where it does not run, and each run takes
   30 to 40 minutes on a Mac), so the nightly run is the guard for anything the path filter misses. Run it by hand
   from the Actions tab when your PR touches none of those, or run `apps/apple/scripts/run-must-keep.sh` on a Mac
   (starts the demo server on a free port, runs the tests, stops it). A red nightly run is listed under Actions >
   Apple must-keep UI tests (filter: event schedule); see rule 9.
   The script runs a row that failed once more on a fresh demo server (a slow Mac runner fails different rows from run to
   run), so a red run means a row failed twice; the log shows a RETRY line when that happened. A row that needs the retry
   to pass often is still a flaky row: fix it (rule 9).
2. **A redesign PR must not make any row fail.**
3. **Never delete or loosen a test to get a PR through.** If a feature is removed or moved on
   purpose, change its row here **and** its test in the same PR, and say so in the PR description
   ("Intentional change: MK-02 now starts from X").
4. **Accessibility labels are the contract.** The tests find buttons by label. If you rename a
   button, keep its label or update the row and test in the same PR.
5. **A bug that reached a user adds a row.** Fix it, add the row and test, so it cannot return.
6. Rows describe what the person does and sees, not how it looks. Looks belong to the snapshot tests.
7. Strict tests: an unreachable step is a failure, never a skip.
8. **Every native fix that changes something a person taps adds or updates a row in the same PR**, with
   its test, and the PR body says the list was run by hand and what the result was (which rows passed,
   which failed). A fix with no row is how the same bug comes back.
9. **A row that fails when the list is run by hand becomes a task at once.** File one task per failed row
   without waiting for a person: `fix_class` small_fix, PR base main, driver Developer, linked back to
   the task that asked for the run, created at backlog and then moved to todo (the quick fix flow).
10. Data a row needs lives in `scripts/demo-server/fixtures.mjs` and must have the shape the real API
   sends (`null`, not placeholders such as `0` for "no thread").

## The list

| ID | What the person does | What must happen | Limit: what it does not prove | Test |
|----|----------------------|------------------|-------------------------------|------|
| MK-01 | On For you, taps **Live briefing** in the top bar | The call screen opens (End call and Minimise call buttons) | The call connects (in the demo it always reads "Couldn't connect the call"), audio works, which agent it is with | `testMK01_LiveBriefingFromForYou` |
| MK-02a | In the Chief of Staff chat, taps the black **Live** disc beside dictation in the composer (the header has no Live button since spec P) | The call screen opens | Which agent the call is with; that it connects | `testMK02a_LiveWithChiefOfStaffFromChat` |
| MK-02b | In the Outreach room (several agents), taps **Live** (the black disc in the composer, or **Live conversation** in the + menu where a flow room has no dictation) | The call screen opens | Same | `testMK02b_LiveWithAgentRoomFromChat` |
| MK-03 | Long-presses a message and chooses **Reply in thread** | The thread opens with a Reply field | That a reply is sent | `testMK03_ReplyInThread` |
| MK-03b | Long-presses a message and chooses **Select text** | The sheet opens with the words and a Done button | That a single word can be selected and copied | `testMK03b_SelectText` |
| MK-04 | In a chat, sees a message with replies | Shows "2 replies", replies stay out of the main timeline, tapping opens both replies | Unread counts, replies by agents, "also send to chat" | `testMK04_ThreadWithRepliesOpens` |
| MK-05 | In a chat, opens a long email draft card, then scrolls up and taps **Jump to latest** | The card opens and offers its Send button (the screen stays responsive); Show full draft opens the whole text; the jump button shows and brings the end back | Editing the draft text, approving it, a draft that is already sent | `testMK05_LongDraftCardOpensInChat` |
| MK-06 | Opens Search from the profile sheet, types a chat's name, and long-presses the chat in the results | The chat's menu shows (Pin, Archive, Delete), the same as in the Chats list | Using any menu action; the menu for an item result; that search finds anything the demo does not contain | `testMK06_SearchResultLongPressMenu` |
| MK-07a | With a picture on the clipboard, long-presses the message field in a chat | The field's menu offers **Paste** | That the picture is attached (MK-07c); the keyboard's Paste from Screenshots suggestion, which a test cannot tap (it uses the same paste handling as this menu) | `testMK07a_FieldMenuOffersPasteForImage` |
| MK-07b | With a picture on the clipboard, taps the **+** (Attach) button in a chat | The menu lists **Paste image**: the system paste button, which keeps the label "Paste image" although its title reads "Paste" | That the picture is attached, and that iOS shows no Allow Paste prompt (the test cannot see that) | `testMK07b_AttachMenuOffersPasteImage` |
| MK-07c | With a picture on the clipboard, long-presses the message field, taps **Paste** | The picture becomes a chip in the composer (its Remove button shows) | That the keyboard's Paste from Screenshots suggestion does the same (checked by hand on an iPhone); a photo copied from Photos | `testMK07c_FieldPasteAddsImageChip` |
| MK-07d | With text on the clipboard, long-presses the message field and taps **Paste** | The words land in the field and no chip appears | Long text (MK-09); a clipboard with text and a picture together | `testMK07d_TextPasteStaysText` |
| MK-07e | With a PDF on the clipboard, long-presses the message field, taps **Paste** | The file becomes a chip in the composer (its Remove button shows) | That the chip keeps the copied file's name and that the keyboard's "Paste from <app>" suggestion does the same (checked by hand on an iPhone); several files at once | `testMK07e_FieldPasteAddsFileChip` |
| MK-08 | In the Webinars chat, types a line and taps **Send** | The line shows in the chat | That the real server accepts it (the demo server echoes it); sending with attachments, mentions or a quote | `testMK08_TypeAndSendShowsMessage` |
| MK-09 | In the Webinars chat, pastes 8,200 characters and taps **Send** | The composer says the message goes as a file, and the chat shows the short message "…is attached as message-….txt" | That the file's content is right, or opens; a message just under 8,000 characters. The text is pasted, not typed | `testMK09_LongMessageSendsAsFile` |
| MK-09b | In the Webinars chat, pastes 8,200 characters, taps the expand control in the bar, taps **Close**, taps expand again and taps **Send message** | The full-screen view opens with a Close button and Send; Close returns to the bar with the text still there; Send closes the view and the chat shows the short message "…is attached as message-….txt" | That the text in the view is the pasted text and opens at the top, the formatting row and mic above the keyboard, dragging the text down hides the keyboard (all by hand on an iPhone); the control staying hidden under 600 characters | `testMK09b_FullScreenComposerOpensClosesAndSends` |
| MK-10 | In the Contoso renewal chat, opens the thread under a message with two replies, the first from the Chief of Staff | The thread shows the agent's reply and the person's reply | Unread counts; that an agent writes a reply (the words are demo data); replying to the agent | `testMK10_AgentReplyInThreadIsReachable` |
| MK-11 | In Chats, taps **Threads**, then a thread in the list | The Threads list names the chat and the newest reply; the thread opens with the agent's reply | The New and Earlier split (the demo has one read thread); that the list refreshes when a reply arrives | `testMK11_ThreadsListOpensThread` |
| MK-12 | On For you, taps the recommended option of the first decision card (Send all 7) | The card leaves the open list, the choice shows as a receipt or toast, and Undo is offered | That the choice reaches the server or an agent (the demo records a comment), that Undo works, the confirm step for a destructive option | `testMK12_PickDecisionOptionOnForYou` |
| MK-13 | In the Priya Rao chat, types **@Pri** and picks Priya Rao | The list shows Priya Rao, and the pick becomes a chip in the composer | That the message is sent with the mention (nothing is sent); that an agent wakes up on it | `testMK13_MentionSomeoneInComposer` |
| MK-14 | In the profile sheet, taps **Sign out**, confirms, then signs in again with an email and password | The sign-in screen shows after signing out; signing in opens the app on For you | That the password is checked (the demo accepts any), sign-in with Apple or a code, the discarded queue | `testMK14_SignOutAndSignIn` |
| MK-15a | On an older message of their own (a newer one sits below it), long-presses it, chooses **Edit**, adds words and taps Send | The composer says "Editing message"; the chat shows the edited words | The "edited" mark; editing in a thread (object comments are MK-18) | `testMK15a_EditOwnMessage` |
| MK-15b | Long-presses a message and taps 👍 in the menu | The message shows a 👍 chip with a count of 1 | Taking a reaction back; reactions by other people | `testMK15b_ReactToMessage` Passes on the hosted Mac (one-test run, 19 Nov 2026). Run 9 failed because the old test opened More on the newest message and tapped the emoji twice; the long-press rewrite fixed both. |
| MK-15c | Sends a message the server refuses | The chat shows "Not sent", and its long-press menu offers **Delete**, which removes it | Deleting a message that was sent: the app has no such action. Retry is not tapped | `testMK15c_DeleteUnsentMessage` |
| MK-16 | In the Priya Rao chat, taps **+** (Attach), then **File** | The system file picker opens | Choosing a file and attaching it (the picker is a system screen); photos and the camera. A long message going as a file is MK-09 | `testMK16_AttachMenuOpensFilePicker` |
| MK-17 | In Settings, opens **Integrations**, searches PostHog, taps it, pastes a key and taps **Connect** | PostHog is under Your integrations | The sign-in sheet of an OAuth provider (Slack, Linear, Google): it opens a system sheet the demo cannot finish; that the key is valid | `testMK17_ConnectIntegrationWithKey` Changed for the shelves page (search instead of the Discover tab), not yet run on a Mac. Known failing before the change (run 9): Settings stays open with the Integrations row highlighted after three taps; test or app not told apart. Task: https://maskin.io/e2877e32-2c11-489e-96c8-a76200908ed4/objects/d19ad83d-c639-4cb3-b394-ec1f38f87095 |
| MK-18 | On an item (Q4 webinar), posts a comment, long-presses it, chooses **Edit**, adds words and taps Send | The composer says it is editing; the comment shows the new words and an "edited" mark | That the real server accepts the edit (the demo server does), that only the author is offered Edit (unit-tested, not driven), editing a reply | `testMK18_EditOwnObjectComment` |
| MK-19 | In the Contoso renewal thread, long-presses their own reply ("Thanks, I will raise it with Contoso."), chooses **Edit**, changes the words and taps Send | The reply bar shows the "Editing message" strip; the thread shows the new words | The "edited" mark; that the real server accepts the edit (the demo server does); that Edit is not offered on someone else's reply (unit-tested, not driven); editing the thread's first message | `testMK19_EditOwnReplyInThread` |
| MK-20 | Opens the profile sheet from the Account button | On iPad the first row is **Switch workspace** and names the current workspace; on iPhone there is no such row and the **Switch** button on the workspace card opens the workspace picker | Switching to another workspace (the demo has one); the iPad row in portrait, which this iPhone run does not draw | `testMK20_ProfileSheetSwitchWorkspaceRow` |
| MK-21 | Starts a live call (Live briefing), taps **Minimise call**, then **Open call** | Minimising shows the call bar above the chat with an Open call button; Open call brings the full-screen call back (End call and Minimise call show again) | That the text box shows under the bar and a typed line reaches the agent in the call (needs a real call); the swipe down, which a test cannot do on this screen; More menu rows | `testMK21_MinimiseAndOpenTheCall` |
| MK-22 | Opens the Chats tab and looks at the Chats header, then opens the Chief of Staff chat and looks at its header | Neither the Chats header nor the chat header has an Agents button, and the chat header has no Threads button (Sebastian removed the Agents button on 28 Dec, spec BB; Agents stays in the profile menu) | That the profile menu entry opens the list of agents; that the Live disc is black (a look, not a tap); the iPad list header, which this iPhone run does not draw | `testMK22_ChatsHeaderHasNoAgentsButton`, `testMK22_ChatHeaderHasNoAgentsButton` Not yet run on a Mac. |
| MK-23 | In the Chats list, swipes a chat row to the left | Archive, Read (Unread on a read chat), Pin (Unpin on a pinned one) and Later are offered; Later answers with the toast "Moved to Later…" and Undo | That the chat really moves to Later, is pinned, archived or marked read (the demo server does not keep them); Undo; a full swipe; the Later button on a chat that is already on Later (it is not offered there) | `testMK23_SwipeLeftOnChatRowOffersArchiveReadPinLater` Not yet run on a Mac. |
| MK-23b | In the Chats list, swipes a chat that stopped ("Stopped. Usage limit reached.") to the right | Retry is offered, and answers with the toast "Retrying" | That the chat starts again (the demo server answers, nothing runs); that Retry is not offered on a chat that did not stop | `testMK23b_SwipeRightOnStoppedChatOffersRetry` Not yet run on a Mac. |
| MK-24 | In the Chats list, long-presses a chat row | The menu offers Archive, Later, Pin and Mark read. Delete is not in this menu (it is in the search result menu, MK-06; the list behind the menu has no Delete in the code today) | That any menu action works (MK-23 covers the same actions by swipe); the menu on a stopped chat, which adds Retry; the Later check counts the Later labels before and after the press and expects one more, because the Later filter pill above the list has the same label and may be scrolled out of the tree | `testMK24_LongPressChatRowShowsMenu` Not yet run on a Mac. |
| MK-25 | In the Chats list, pulls the list down past its top | The search field "Search chats" opens, and Close search closes it | That the search finds anything (MK-06); the same pull on Flows and Items (`PullDownSearchTests`, not part of this list) | `testMK25_PullDownOnChatsOpensSearch` Not yet run on a Mac. |
| MK-26 | Long-presses the Maskin icon on the Home Screen and taps New message, or For you | New message opens the new message sheet, For you opens For you | Limit: no UI test can press an icon on the Home Screen, so this row is guarded by a unit test, not a UI test. It proves the two quick actions in `project.yml` (types and titles, in order) match the app's list. It does not prove the tap opens the right screen, or that the icon menu shows on a device (check by hand on an iPhone) | `HomeScreenQuickActionTests.theHomeScreenMenuInProjectYmlIsNewMessageThenForYou` (unit test, runs with `swift test`) Not yet run on a Mac. |
| MK-27 | Taps the round + at the end of the tab bar | The new message sheet opens with Chief of Staff already in To | That a message can be sent from it (`NewMessageSheetTests`); the + on iPad, which sits in the bottom bar | `testMK27_PlusButtonOpensNewMessage` Not yet run on a Mac. |
| MK-27b | With a hardware keyboard, presses Cmd N | The new message sheet opens (To is empty) | That the shortcut works on a real iPhone with a keyboard: a simulator key press is the only check. If this fails only here, the keyboard route is the cause, not the sheet | `testMK27b_CmdNOpensNewMessage` Not yet run on a Mac. |
| MK-28 | With a hardware keyboard, presses Cmd K | Search opens with its search field | Same as MK-27b; that search finds anything (MK-06) | `testMK28_CmdKOpensSearch`. Limit: on the Mac CI simulator the Cmd K key press never reached the app in two runs (Cmd N does), so the UI test skips with that reason when the screen is unchanged. The action behind the shortcut is covered by a unit test, and the Cmd K binding on the Go menu item is guarded by `searchKeepsItsCmdKBinding` in `ShellCommandsTests`. |
| MK-29 | On the Q4 webinar item, reads the top of the page, then taps **Take back** on the go-ahead | Under the meta line: the next step (Send the speaker brief), one row "Done when: 1 of 2 true" and "Go-ahead from Sindre Aasen". After Take back the go-ahead line is gone and the Done when row stays | That the server keeps it taken back beyond the run (the demo keeps it until restart); the Running chip and its Watch and Stop (the demo has no running session), a blocked step and an overdue one (covered by unit tests) | `testMK29_ItemPageTopAndTakeBack`. Not yet run on a Mac. |

## Candidates to add next

None at the moment. Add a line here when you find a gesture or shortcut with no row.
