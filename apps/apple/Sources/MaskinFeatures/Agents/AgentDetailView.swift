import MaskinCore
import MaskinDesign
import MaskinUI
import SwiftUI

/// One agent: its editable identity, what it is working on and what waits behind it, its recent
/// runs, and then a vertical list of pages (Overview, Setup, Triggers, Items, plus Computer while
/// it has one). Name, what it owns and instructions are editable here; everything saves
/// optimistically and rolls back with a notice if the server refuses.
struct AgentDetailView: View {
	let store: AgentDetailStore
	/// Called once the agent is deleted so the host can leave the screen.
	var onDeleted: () -> Void = {}
	/// The flows this agent works in, by name. Empty while loading or when it is in none.
	var flows: [LoopSummary] = []
	/// The workspace's triggers; the ones that wake this agent show on its Triggers tab. Nil in previews.
	var triggers: TriggersStore?
	/// The objects this agent drives (its Overview). Empty while loading.
	var objects: [WorkObject] = []
	/// The name and kind of the item a run is for, once known. Nil while loading or unreadable.
	var itemInfo: (String) -> AgentItemInfo? = { _ in nil }
	@State private var showNewTrigger = false
	@State private var showComputer = false
	@Environment(AppRuntime.self) private var runtime: AppRuntime?
	@State private var confirmDelete = false
	@State private var sessionToStop: AgentSession?
	@State private var logSession: AgentSession?

	/// False for a viewer, who cannot change the agent.
	private var canEdit: Bool { runtime?.environment.workspaces.selected?.role != "viewer" }

	/// Agents are changed by talking to someone, not through a form.
	private func changeInChat() {
		guard let name = store.profile?.name else { return }
		runtime?.buildInChat(L10n.tr("I'd like to change the agent {{name}}. ", ["name": name]))
	}

	/// Start a conversation with this agent, or straight into a live call with it.
	private func startChat(live: Bool) {
		guard let profile = store.profile else { return }
		runtime?.startChat(
			with: ChatParticipant(id: profile.id, name: profile.name, kind: .agent), live: live)
	}

	var body: some View {
		ScrollView {
			VStack(alignment: .leading, spacing: MaskinSpace.s12) {
				if let profile = store.profile {
					AgentDetailContent(
						profile: profile, store: store, flows: flows, canEdit: canEdit,
						triggers: triggers?.triggers.filter { $0.targetActorID == profile.id } ?? [],
						onToggleTrigger: { id, on in Task { await triggers?.setEnabled(id, on) } },
						onNewTrigger: triggers == nil ? nil : { showNewTrigger = true },
						onStop: { sessionToStop = $0 },
						onRetry: { session in Task { await store.retry(session) } },
						onOpenLog: runtime == nil ? nil : { logSession = $0 },
						onChangeInChat: { changeInChat() },
						objects: objects, onOpenObject: { runtime?.openObject($0) }, itemInfo: itemInfo,
						onOpenFlow: runtime == nil ? nil : { runtime?.openLoop($0) },
						onOpenComputer: computerAction)
				} else {
					placeholder
				}
			}
			.padding(MaskinSpace.s9)
			.frame(maxWidth: 720, alignment: .leading)
			.frame(maxWidth: .infinity)
		}
		.ambientBackground()
		.navigationTitle("")
		#if os(iOS)
		.navigationBarTitleDisplayMode(.inline)
		#endif
		.toolbar {
			if store.profile != nil {
				ToolbarItemGroup(placement: .primaryAction) {
					Button { startChat(live: false) } label: { Image(systemName: "message") }
						.accessibilityLabel("Message \(store.profile?.name ?? "agent")")
					Button { startChat(live: true) } label: { Image(systemName: "waveform") }
						.accessibilityLabel("Live with \(store.profile?.name ?? "agent")")
					Menu {
						if store.canEnable {
							Button("Enable agent") { Task { await store.enable() } }
						} else if store.canDisable {
							Button("Disable agent") { Task { await store.disable() } }
						}
						if store.canDelete {
							Button("Delete agent", role: .destructive) { confirmDelete = true }
						}
					} label: { Image(systemName: "ellipsis") }
						.accessibilityLabel("More for \(store.profile?.name ?? "agent")")
				}
			}
		}
		.refreshable { await store.refresh() }
		.sheet(item: $logSession) { session in
			if let runtime, let workspaceID = runtime.environment.workspaceId {
				NavigationStack {
					SessionLogsView(
						sessionID: session.id,
						api: APISessionLogsSource(client: runtime.environment.client, workspaceID: workspaceID),
						session: store.sessions.first { $0.id == session.id } ?? session,
						onStop: { _ = await store.stopSession(session.id) })
				}
				.presentationDetents([.large])
			}
		}
		.sheet(isPresented: $showNewTrigger) {
			if let triggers {
				NewTriggerSheet(store: triggers, onCreated: { _ in }, presetAgentID: store.profile?.id)
			}
		}
		#if os(iOS)
		.fullScreenCover(isPresented: $showComputer) {
			if let runtime, let profile = store.profile {
				ComputerScreen(
					agentName: profile.name, agentID: profile.id, environment: runtime.environment,
					onDone: { showComputer = false })
			}
		}
		#endif
		.confirmationDialog(
			"Delete \(store.profile?.name ?? "this agent")?", isPresented: $confirmDelete,
			titleVisibility: .visible
		) {
			Button("Delete agent", role: .destructive) {
				Task { if await store.delete() { onDeleted() } }
			}
		} message: {
			Text("Its past sessions stay in history, but it can't run again. This can't be undone.")
		}
		.confirmationDialog(
			"Stop this session?", isPresented: Binding(get: { sessionToStop != nil }, set: { if !$0 { sessionToStop = nil } }),
			titleVisibility: .visible, presenting: sessionToStop
		) { session in
			Button("Stop session", role: .destructive) { Task { await store.stopSession(session.id) } }
		} message: { _ in
			Text("The agent stops what it's doing now. Work in progress may be lost.")
		}
		.alert(
			"Something went wrong", isPresented: Binding(get: { store.notice != nil }, set: { if !$0 { store.notice = nil } })
		) {
			Button("OK", role: .cancel) {}
		} message: {
			Text(store.notice ?? "")
		}
	}

	/// The Computer tab opens the live view. Only on iOS, where the viewer exists.
	private var computerAction: (() -> Void)? {
		#if os(iOS)
		runtime == nil ? nil : { showComputer = true }
		#else
		nil
		#endif
	}

	@ViewBuilder
	private var placeholder: some View {
		switch store.phase {
		case .failed(let message):
			EmptyState(symbol: "wifi.exclamationmark", title: L10n.tr("Couldn't open this agent"), message: message) {
				Button("Try again") { Task { await store.refresh() } }.buttonStyle(.secondaryAction)
			}
		default:
			LoadingSkeleton(rows: 5)
		}
	}
}

/// The loaded body, split out so snapshots can render it without sheets and dialogs.
struct AgentDetailContent: View {
	let profile: AgentProfile
	let store: AgentDetailStore
	var flows: [LoopSummary] = []
	/// False for a viewer: the Owns line is read-only, and hidden while empty.
	var canEdit = true
	/// The triggers that wake this agent, already filtered.
	var triggers: [Trigger] = []
	var onToggleTrigger: (String, Bool) -> Void = { _, _ in }
	/// Nil hides "New trigger" (previews, or no trigger store).
	var onNewTrigger: (() -> Void)?
	var onStop: (AgentSession) -> Void = { _ in }
	var onRetry: (AgentSession) -> Void = { _ in }
	/// Nil hides the log links (previews, snapshots).
	var onOpenLog: ((AgentSession) -> Void)?
	var onChangeInChat: () -> Void = {}
	/// The objects this agent drives, and what tapping one does.
	var objects: [WorkObject] = []
	var onOpenObject: (String) -> Void = { _ in }
	/// The name and kind of the item a run is for. Nil while it loads or cannot be read.
	var itemInfo: (String) -> AgentItemInfo? = { _ in nil }
	/// Nil hides the flow chips' action (they still show).
	var onOpenFlow: ((String) -> Void)?
	/// Nil hides the Computer tab.
	var onOpenComputer: (() -> Void)?

	enum Tab: String, CaseIterable, Identifiable {
		case overview = "Overview"
		case setup = "Setup"
		case triggers = "Triggers"
		case objects = "Items"
		case computer = "Computer"
		var id: String { rawValue }
		var title: LocalizedStringKey { LocalizedStringKey(rawValue) }
	}

	private enum Field: Hashable { case name, owns, instructions, tag }

	@State private var tab: Tab = .overview
	@State private var showAllQueued = false
	@State private var nameDraft = ""
	@State private var ownsDraft = ""
	@State private var instructionsDraft = ""
	@State private var addingTag = false
	@State private var tagDraft = ""
	@State private var tagError: String?
	@FocusState private var focus: Field?

	/// The rows of the page list; Computer only while the agent has a live session.
	private var pages: [Tab] {
		Tab.allCases.filter { $0 != .computer || (onOpenComputer != nil && store.liveSession != nil) }
	}

	var body: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s12) {
			if tab == .overview {
				hero
				banner
				nowBlock
				queueBlock
				recentBlock
				pageMenu
			} else {
				pageHeader
				banner
				switch tab {
				case .setup: setup
				case .triggers: triggersTab
				case .objects: objectsPage
				case .computer: computer
				case .overview: EmptyView()
				}
			}
		}
		.onChange(of: profile.name, initial: true) { _, name in if focus != .name { nameDraft = name } }
		.onChange(of: profile.description, initial: true) { _, text in
			if focus != .owns { ownsDraft = text ?? "" }
		}
		.onChange(of: profile.systemPrompt, initial: true) { _, text in
			if focus != .instructions { instructionsDraft = text ?? "" }
		}
		.onChange(of: focus) { old, _ in
			switch old {
			case .name: commitName()
			case .owns: commitOwns()
			case .instructions: commitInstructions()
			case .tag, nil: break
			}
		}
	}

	// MARK: - Hero

	private var hero: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s8) {
			HStack(spacing: MaskinSpace.s9) {
				ActorAvatar(
					name: profile.name, kind: .agent, size: MaskinSpace.s14 * 2, seed: profile.id,
					mood: AgentMood(store.status))
				VStack(alignment: .leading, spacing: MaskinSpace.s2) {
					TextField("Name", text: $nameDraft)
						.maskinText(.title)
						.foregroundStyle(MaskinColor.ink)
						.focused($focus, equals: .name)
						.submitLabel(.done)
						.onSubmit { focus = nil }
					AgentDisplayStateLabel(state: store.displayState)
				}
			}
			ownsRow
			tagsField
		}
	}

	/// The "Owns" line. Empty for a viewer: no row. Empty for an editor: one tappable line that
	/// starts the edit. Otherwise the label and the text: a field with a dashed underline for an editor,
	/// plain text for a viewer.
	@ViewBuilder private var ownsRow: some View {
		let row = AgentOwnsRow.resolve(text: ownsDraft, canEdit: canEdit, editing: focus == .owns)
		if row != .hidden {
			HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
				if row == .owns { Text("Owns").maskinText(.body).foregroundStyle(MaskinColor.ink4) }
				if canEdit {
					TextField(
						row == .owns ? L10n.tr("What does this agent own?") : AgentOwnsRow.addPromptTitle,
						text: $ownsDraft, axis: .vertical
					)
					.maskinText(.body)
					.foregroundStyle(MaskinColor.ink)
					.focused($focus, equals: .owns)
					.frame(minHeight: row == .addPrompt ? MaskinSpace.touchMin : nil, alignment: .leading)
					.padding(.bottom, MaskinSpace.s1)
					.overlay(alignment: .bottom) {
						if row == .owns {
							Rectangle().stroke(MaskinSurface.line, style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
								.frame(height: 1)
						}
					}
				} else {
					// A viewer gets plain text: a disabled TextField can dim to grey.
					Text(ownsDraft)
						.maskinText(.body)
						.foregroundStyle(MaskinColor.ink)
						.frame(maxWidth: .infinity, alignment: .leading)
						.padding(.bottom, MaskinSpace.s1)
				}
			}
		}
	}

	// MARK: - Tags

	/// The agent's tags: chips with a remove button, an add button that opens a field, and a line
	/// saying the first tag in A to Z order is its team. A viewer sees the chips and nothing to tap.
	/// Left out while the tags could not be read, so a save never overwrites a list we never saw.
	@ViewBuilder
	private var tagsField: some View {
		if let tags = profile.tags, !(tags.isEmpty && !canEdit) {
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s4) {
					Text("Tags").maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
					TagFlowLayout(spacing: MaskinSpace.s3) {
						ForEach(tags, id: \.self) { tag in
							FileTagChip(tag: tag, onRemove: canEdit ? { Task { await store.removeTag(tag) } } : nil)
						}
						if canEdit, !addingTag {
							Button {
								tagError = nil
								addingTag = true
							} label: {
								Label("Add tag", systemImage: "plus")
									.maskinText(.caption)
									.foregroundStyle(MaskinColor.ink4)
									.padding(.horizontal, MaskinSpace.s7)
									.padding(.vertical, MaskinSpace.s3)
									.overlay(Capsule().strokeBorder(MaskinSurface.line, style: StrokeStyle(lineWidth: 1, dash: [3, 3])))
									// The pill stays small; the tap area is at least 44pt tall.
									.frame(minHeight: 44)
									.contentShape(Rectangle())
							}
							.buttonStyle(.plain)
							.accessibilityLabel("Add tag")
						}
					}
					.accessibilityElement(children: .contain)
					.accessibilityLabel("Tags")
				}
				if canEdit, addingTag {
					TextField("Find or create a tag", text: $tagDraft)
						.maskinText(.body)
						.textFieldStyle(.plain)
						#if os(iOS)
						.textInputAutocapitalization(.never)
						#endif
						.autocorrectionDisabled()
						.submitLabel(.done)
						.focused($focus, equals: .tag)
						.onSubmit(commitTag)
						.accessibilityLabel("New tag")
				}
				if let tagError {
					Text(tagError).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
				}
				if canEdit {
					Text(AgentTagRules.hint).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
				}
			}
			.onChange(of: addingTag) { _, adding in if adding { focus = .tag } }
			.onChange(of: focus) { old, new in
				// Leaving the field closes it, keeping what was typed as a tag, like Enter.
				if old == .tag, new != .tag, addingTag { commitTag() }
			}
		}
	}

	private func commitTag() {
		let text = tagDraft
		Task { @MainActor in
			let failure = await store.addTag(text)
			if let failure, let message = failure.message {
				// A refused name keeps the field open so another can be typed.
				tagError = message
				return
			}
			tagError = nil
			tagDraft = ""
			addingTag = false
		}
	}

	@ViewBuilder
	private func flowChip(_ flow: LoopSummary) -> some View {
		let label = Text(AgentTeams.name(of: flow))
			.maskinText(.subhead).fontWeight(.semibold)
			.foregroundStyle(MaskinColor.ink)
			.padding(.horizontal, MaskinSpace.s7)
			.frame(minHeight: MaskinSpace.touchMin)
			.overlay(Capsule().strokeBorder(MaskinSurface.line))
			.contentShape(Capsule())
		if let onOpenFlow {
			Button { onOpenFlow(flow.id) } label: { label }.buttonStyle(.maskinPressed(.shrink))
		} else {
			label
		}
	}

	private func commitName() {
		let name = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !name.isEmpty else { nameDraft = profile.name; return }
		guard name != profile.name else { return }
		Task { await store.save(AgentEdit(name: name)) }
	}

	private func commitOwns() {
		let text = ownsDraft.trimmingCharacters(in: .whitespacesAndNewlines)
		guard text != (profile.description ?? "") else { return }
		Task { await store.save(AgentEdit(description: text)) }
	}

	private func commitInstructions() {
		guard instructionsDraft != (profile.systemPrompt ?? "") else { return }
		Task { await store.save(AgentEdit(systemPrompt: instructionsDraft)) }
	}

	// MARK: - Banner: failed or disabled

	@ViewBuilder private var banner: some View {
		if store.status == .paused {
			Text("Disabled. Running sessions were held where they stopped. Enable the agent to continue.")
				.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
				.frame(maxWidth: .infinity, alignment: .leading)
				.padding(MaskinSpace.s9)
				.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
		} else if store.status == .failed, let failed = store.sessions.first(where: \.isFailure) {
			failedBanner(failed)
		}
	}

	private func failedBanner(_ session: AgentSession) -> some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s4) {
			HStack(spacing: MaskinSpace.s5) {
				Circle().fill(MaskinStatus.alert.fg).frame(width: MaskinSpace.s4, height: MaskinSpace.s4)
					.accessibilityHidden(true)
				Text("\(profile.name) stopped on its last run")
					.maskinText(.headline).foregroundStyle(MaskinColor.ink)
			}
			Text("The run ended before it finished.")
				.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
			HStack(spacing: MaskinSpace.s7) {
				if store.canRun { textButton("Retry", tint: MaskinColor.sigInk) { onRetry(session) } }
				if let onOpenLog { textButton("See log", tint: MaskinColor.ink) { onOpenLog(session) } }
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.padding(MaskinSpace.s9)
		.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
		.accessibilityElement(children: .contain)
	}

	private func textButton(_ title: LocalizedStringKey, tint: Color, action: @escaping () -> Void) -> some View {
		Button(action: action) {
			Text(title).maskinText(.body).fontWeight(.semibold).foregroundStyle(tint)
				.frame(minHeight: MaskinSpace.touchMin)
				.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
	}

	// MARK: - Now, queue and recent

	/// What a run is for, in words: its item, else the trigger that started it, else its prompt.
	private func runTitle(_ session: AgentSession) -> String {
		if let id = session.initiatedFromObjectID, let info = itemInfo(id), !info.title.isEmpty { return info.title }
		if let id = session.triggerID, let name = triggers.first(where: { $0.id == id })?.name { return name }
		let prompt = session.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
		return prompt.isEmpty ? L10n.tr("Run") : prompt
	}

	/// The small tag beside a run: the item's kind, or Trigger when no item started it.
	private func runTag(_ session: AgentSession) -> String? {
		if let id = session.initiatedFromObjectID, let info = itemInfo(id) { return info.kind }
		if let id = session.triggerID, triggers.contains(where: { $0.id == id }) { return L10n.tr("Trigger") }
		return nil
	}

	/// The item behind a run, when it has one that can be opened.
	private func openableItem(_ session: AgentSession) -> String? {
		session.initiatedFromObjectID
	}

	/// The name of the run as a line: tapping it opens the item when there is one.
	@ViewBuilder
	private func runName(_ session: AgentSession, working: Bool = false) -> some View {
		let title = Text(working ? L10n.tr("Working on {{item}}", ["item": runTitle(session)]) : runTitle(session))
			.maskinText(.headline).foregroundStyle(MaskinColor.ink)
		if let item = openableItem(session), itemInfo(item) != nil {
			Button { onOpenObject(item) } label: {
				title.multilineTextAlignment(.leading)
					.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
					.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.accessibilityHint("Opens the item")
		} else {
			title.multilineTextAlignment(.leading)
		}
	}

	@ViewBuilder private var nowBlock: some View {
		let load = store.workload
		VStack(alignment: .leading, spacing: MaskinSpace.s7) {
			ForEach(load.working) { session in nowRow(session) }
			ForEach(load.waiting) { session in waitingRow(session) }
			if load.working.isEmpty && load.waiting.isEmpty { quietLine(load) }
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.accessibilityElement(children: .contain)
		.accessibilityLabel(L10n.tr("What {{name}} is doing", ["name": profile.name]))
	}

	/// Nothing is running: say whether something is queued, or when the last run ended.
	@ViewBuilder
	private func quietLine(_ load: AgentWorkload) -> some View {
		if !load.queued.isEmpty {
			Text("Nothing running yet").maskinText(.headline).foregroundStyle(MaskinColor.ink)
		} else if store.phase == .loaded {
			Text("Nothing running").maskinText(.headline).foregroundStyle(MaskinColor.ink)
			if let ended = store.recent.first?.completedAt {
				HStack(spacing: MaskinSpace.s2) {
					Text("Last run finished")
					RelativeTime(ended, style: .relative)
				}
				.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
			}
		}
	}

	private func nowRow(_ session: AgentSession) -> some View {
		let hasItem = session.initiatedFromObjectID.map { itemInfo($0) != nil } ?? false
		return HStack(alignment: .top, spacing: MaskinSpace.s5) {
			Circle().fill(MaskinColor.sigInk).frame(width: MaskinSpace.s4, height: MaskinSpace.s4)
				.padding(.top, MaskinSpace.s4)
				.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				if let tag = runTag(session) { MonoLabel(tag) }
				runName(session, working: hasItem)
				TimelineView(.periodic(from: .now, by: 30)) { context in
					Text(session.nowLine(now: context.date))
						.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
				}
			}
			Spacer(minLength: MaskinSpace.s3)
			if let onOpenLog { textButton("Watch", tint: MaskinColor.sigInk) { onOpenLog(session) } }
			textButton("Stop", tint: MaskinColor.ink3) { onStop(session) }
		}
	}

	private func waitingRow(_ session: AgentSession) -> some View {
		HStack(alignment: .top, spacing: MaskinSpace.s5) {
			Circle().fill(MaskinColor.warningStrong).frame(width: MaskinSpace.s4, height: MaskinSpace.s4)
				.padding(.top, MaskinSpace.s4)
				.accessibilityHidden(true)
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text("Waiting on you").maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.warningStrong)
				runName(session)
				TimelineView(.periodic(from: .now, by: 30)) { context in
					Text(session.nowLine(now: context.date))
						.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
				}
			}
			Spacer(minLength: MaskinSpace.s3)
			if let onOpenLog { textButton("Open", tint: MaskinColor.sigInk) { onOpenLog(session) } }
		}
	}

	@ViewBuilder private var queueBlock: some View {
		let load = store.workload
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			Text(load.queueLine()).maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
			if !load.queued.isEmpty {
				let rows = showAllQueued ? load.queued : load.queuePreview
				ForEach(Array(rows.enumerated()), id: \.element.id) { index, session in
					queuedRow(session, position: index + 1)
					Divider().overlay(MaskinSurface.separator)
				}
				if load.queued.count > AgentWorkload.queuePreviewCount {
					Button {
						MaskinHaptics.play(.selection)
						showAllQueued.toggle()
					} label: {
						Text(
							showAllQueued
								? L10n.tr("Show fewer queued")
								: L10n.tr("Show all {{count}} queued", ["count": String(load.queued.count)]))
							.maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.sigInk)
							.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
							.contentShape(Rectangle())
					}
					.buttonStyle(.plain)
				}
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
		.accessibilityElement(children: .contain)
	}

	private func queuedRow(_ session: AgentSession, position: Int) -> some View {
		HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s5) {
			Text("\(position)").maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
				.frame(minWidth: MaskinSpace.s9, alignment: .leading)
				.accessibilityLabel(L10n.tr("Position {{position}}", ["position": String(position)]))
			VStack(alignment: .leading, spacing: MaskinSpace.s1) {
				Text(runTitle(session)).maskinText(.body).foregroundStyle(MaskinColor.ink)
					.lineLimit(2).multilineTextAlignment(.leading)
				HStack(spacing: MaskinSpace.s2) {
					if let tag = runTag(session) { Text(tag); Text("·") }
					Text(session.stateLabel)
					if let made = session.createdAt {
						Text("·")
						RelativeTime(made, style: .relative)
					}
				}
				.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
			}
			Spacer(minLength: MaskinSpace.s3)
			textButton("Stop", tint: MaskinColor.ink3) { onStop(session) }
		}
		.frame(minHeight: MaskinSpace.touchMin)
	}

	@ViewBuilder private var recentBlock: some View {
		let rows = store.visibleRecent
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			SectionLabel("Recent")
			if rows.isEmpty && store.phase == .loaded {
				Text("No runs yet.").maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
			}
			ForEach(rows) { session in
				recentRow(session)
				Divider().overlay(MaskinSurface.separator)
			}
			if store.canLoadMore {
				Button {
					Task { await store.loadMore() }
				} label: {
					HStack(spacing: MaskinSpace.s3) {
						if store.loadingMore { ProgressView() }
						Text("Load more").maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.sigInk)
					}
					.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
					.contentShape(Rectangle())
				}
				.buttonStyle(.plain)
				.disabled(store.loadingMore)
			}
			if !store.recentFooter.isEmpty {
				Text(store.recentFooter).maskinText(.caption).foregroundStyle(MaskinColor.ink4)
			}
		}
		.frame(maxWidth: .infinity, alignment: .leading)
	}

	private func recentRow(_ session: AgentSession) -> some View {
		let failed = session.isFailure
		let dot = failed ? MaskinStatus.alert.fg : MaskinColor.ink5
		return Button { onOpenLog?(session) } label: {
			HStack(alignment: .firstTextBaseline, spacing: MaskinSpace.s5) {
				Circle().fill(dot).frame(width: MaskinSpace.s4, height: MaskinSpace.s4)
					.accessibilityHidden(true)
				VStack(alignment: .leading, spacing: MaskinSpace.s1) {
					Text(runTitle(session)).maskinText(.body).foregroundStyle(MaskinColor.ink)
						.lineLimit(2).multilineTextAlignment(.leading)
					recentMeta(session, failed: failed)
				}
				Spacer(minLength: 0)
			}
			.frame(minHeight: MaskinSpace.touchMin)
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.disabled(onOpenLog == nil)
		.accessibilityElement(children: .combine)
		.accessibilityHint(onOpenLog == nil ? "" : L10n.tr("Opens the session log"))
	}

	@ViewBuilder
	private func recentMeta(_ session: AgentSession, failed: Bool) -> some View {
		HStack(spacing: MaskinSpace.s2) {
			if let tag = runTag(session) { Text(tag); Text("·") }
			if failed {
				Text("Failed").fontWeight(.semibold).foregroundStyle(MaskinStatus.alert.fg)
			} else if session.status == "completed", let seconds = session.duration() {
				Text(L10n.tr("Done in {{duration}}", ["duration": AgentDuration.short(seconds)]))
			} else {
				Text(session.stateLabel)
			}
			if session.activityDate != nil {
				Text("·")
				RelativeTime(session.activityDate, style: .relative)
			}
		}
		.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
	}

	// MARK: - The page list

	private func summary(_ page: Tab) -> String {
		switch page {
		case .overview: ""
		case .setup: profile.setupSummary
		case .triggers: triggers.isEmpty ? L10n.tr("None") : "\(triggers.count)"
		case .objects: objects.isEmpty ? L10n.tr("None") : "\(objects.count)"
		case .computer: L10n.tr("Live view")
		}
	}

	private func icon(_ page: Tab) -> String {
		switch page {
		case .overview: "circle.grid.2x2"
		case .setup: "slider.horizontal.3"
		case .triggers: "bolt"
		case .objects: "square.stack.3d.up"
		case .computer: "display"
		}
	}

	/// One row per page. The current page (Overview) is bold with no chevron; the rest open their page.
	private var pageMenu: some View {
		VStack(spacing: 0) {
			ForEach(pages) { page in
				let current = page == tab
				Button {
					guard !current else { return }
					MaskinHaptics.play(.selection)
					tab = page
				} label: {
					HStack(spacing: MaskinSpace.s7) {
						Image(systemName: icon(page)).font(.body).foregroundStyle(MaskinColor.ink3)
							.frame(width: MaskinSpace.s12).accessibilityHidden(true)
						Text(page.title).maskinText(.body).fontWeight(current ? .semibold : .regular)
							.foregroundStyle(MaskinColor.ink)
						Spacer(minLength: MaskinSpace.s3)
						Text(summary(page)).maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
						if !current {
							Image(systemName: "chevron.right")
								.font(.footnote.weight(.semibold)).foregroundStyle(MaskinColor.ink5)
								.accessibilityHidden(true)
						}
					}
					.frame(minHeight: MaskinSpace.touchMin)
					.contentShape(Rectangle())
				}
				.buttonStyle(.plain)
				.accessibilityAddTraits(current ? .isSelected : [])
				Divider().overlay(MaskinSurface.separator)
			}
		}
	}

	/// A sub-page's header: back to the overview, then the page's name.
	private var pageHeader: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			Button {
				MaskinHaptics.play(.selection)
				focus = nil
				tab = .overview
			} label: {
				Label(profile.name, systemImage: "chevron.left")
					.maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.sigInk)
					.frame(minHeight: MaskinSpace.touchMin)
					.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			Text(tab.title).maskinText(.title).foregroundStyle(MaskinColor.ink)
		}
	}

	// MARK: - Objects

	@ViewBuilder private var objectsPage: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s3) {
			if objects.isEmpty {
				Text("Nothing yet. Message \(profile.name) to give it work.")
					.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
			}
			ForEach(objects) { object in
				Button { onOpenObject(object.id) } label: {
					HStack(spacing: MaskinSpace.s5) {
						Text(object.title ?? L10n.tr("Untitled"))
							.maskinText(.body).foregroundStyle(MaskinColor.ink).lineLimit(2)
							.multilineTextAlignment(.leading)
						Spacer(minLength: MaskinSpace.s3)
						Text(MaskinStatus.label(for: object.status).capitalized)
							.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
						Image(systemName: "chevron.right")
							.font(.footnote.weight(.semibold)).foregroundStyle(MaskinColor.ink5)
							.accessibilityHidden(true)
					}
					.frame(minHeight: MaskinSpace.touchMin)
					.contentShape(Rectangle())
				}
				.buttonStyle(.plain)
				Divider().overlay(MaskinSurface.separator)
			}
		}
	}

	// MARK: - Setup

	@ViewBuilder private var setup: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s12) {
			if !flows.isEmpty {
				VStack(alignment: .leading, spacing: MaskinSpace.s3) {
					SectionHeader("Works in")
					ScrollView(.horizontal, showsIndicators: false) {
						HStack(spacing: MaskinSpace.s3) {
							ForEach(flows) { flow in flowChip(flow) }
						}
					}
				}
			}
			VStack(alignment: .leading, spacing: MaskinSpace.s4) {
				SectionHeader(L10n.tr("Instructions")) {
					Button("Change in chat", action: onChangeInChat)
						.maskinText(.subhead).fontWeight(.semibold).foregroundStyle(MaskinColor.sigInk)
				}
				TextField("What is this agent's job?", text: $instructionsDraft, axis: .vertical)
					.maskinText(.body).foregroundStyle(MaskinColor.ink2)
					.lineLimit(4...12)
					.focused($focus, equals: .instructions)
					.padding(MaskinSpace.s9)
					.overlay(
						RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous)
							.strokeBorder(MaskinSurface.line))
			}
			if !profile.tools.isEmpty {
				VStack(alignment: .leading, spacing: MaskinSpace.s3) {
					SectionHeader(L10n.tr("Tools"))
					ForEach(profile.tools) { tool in
						HStack {
							Text(tool.name).maskinText(.body).foregroundStyle(MaskinColor.ink)
							Spacer(minLength: MaskinSpace.s3)
							MonoLabel("MCP")
						}
						.frame(minHeight: MaskinSpace.touchMin)
						.accessibilityElement(children: .combine)
						Divider().overlay(MaskinSurface.separator)
					}
				}
			}
			if !profile.skills.isEmpty {
				VStack(alignment: .leading, spacing: MaskinSpace.s3) {
					SectionHeader(L10n.tr("Skills"))
					ForEach(profile.skills, id: \.self) { skill in
						Text(skill).maskinText(.body).foregroundStyle(MaskinColor.ink)
							.frame(minHeight: MaskinSpace.touchMin, alignment: .leading)
							.frame(maxWidth: .infinity, alignment: .leading)
						Divider().overlay(MaskinSurface.separator)
					}
				}
			}
			VStack(alignment: .leading, spacing: MaskinSpace.s3) {
				SectionHeader(L10n.tr("Model"))
				HStack {
					Text("Model").maskinText(.body).foregroundStyle(MaskinColor.ink)
					Spacer(minLength: MaskinSpace.s3)
					Text(profile.llmProvider ?? L10n.tr("Workspace default"))
						.maskinText(.body).foregroundStyle(MaskinColor.ink4)
				}
				.frame(minHeight: MaskinSpace.touchMin)
				.accessibilityElement(children: .combine)
			}
		}
	}

	private func outlinedButton(_ title: LocalizedStringKey, tint: Color, action: @escaping () -> Void) -> some View {
		Button(action: action) {
			Text(title).maskinText(.subhead).fontWeight(.semibold).foregroundStyle(tint)
				.padding(.horizontal, MaskinSpace.s9)
				.frame(minHeight: MaskinSpace.touchMin)
				.overlay(Capsule().strokeBorder(MaskinSurface.line))
				.contentShape(Capsule())
		}
		.buttonStyle(.maskinPressed(.shrink))
	}

	// MARK: - Triggers

	@ViewBuilder private var triggersTab: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s5) {
			if triggers.isEmpty {
				Text("Nothing wakes this agent yet. Add a schedule or an event.")
					.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
			}
			ForEach(triggers) { trigger in
				HStack(spacing: MaskinSpace.s7) {
					VStack(alignment: .leading, spacing: MaskinSpace.s1) {
						Text(trigger.name).maskinText(.body).foregroundStyle(MaskinColor.ink).lineLimit(2)
						Text(trigger.summary).maskinText(.subhead).foregroundStyle(MaskinColor.ink4).lineLimit(3)
					}
					Spacer(minLength: MaskinSpace.s3)
					Toggle(
						"Enabled",
						isOn: Binding(get: { trigger.enabled }, set: { onToggleTrigger(trigger.id, $0) })
					)
					.labelsHidden()
					.accessibilityLabel("\(trigger.name) enabled")
				}
				.frame(minHeight: MaskinSpace.touchMin)
				Divider().overlay(MaskinSurface.separator)
			}
			if let onNewTrigger {
				outlinedButton("+ New trigger", tint: MaskinColor.ink, action: onNewTrigger)
			}
		}
	}

	// MARK: - Computer

	@ViewBuilder private var computer: some View {
		VStack(alignment: .leading, spacing: MaskinSpace.s7) {
			if let live = store.liveSession {
				let title = live.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
				VStack(alignment: .leading, spacing: MaskinSpace.s5) {
					Text("\(profile.name)'s computer").maskinText(.headline).foregroundStyle(MaskinColor.ink)
					Text(title.isEmpty ? "Live" : "Live · \(title)")
						.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
					if let onOpenComputer {
						Button(action: onOpenComputer) { Label("Open computer", systemImage: "display") }
							.buttonStyle(.primaryAction)
					}
				}
				.frame(maxWidth: .infinity, alignment: .leading)
				.padding(MaskinSpace.s9)
				.background(MaskinSurface.fill, in: RoundedRectangle(cornerRadius: MaskinRadius.card2xl, style: .continuous))
			}
			Text("When the agent gets stuck, for example on a sign-in or a captcha, it asks you in chat. You can watch its screen here and take over.")
				.maskinText(.subhead).foregroundStyle(MaskinColor.ink4)
		}
	}
}

enum SessionDuration {
	static func format(_ seconds: TimeInterval) -> String {
		let total = Int(seconds)
		if total < 60 { return "\(total)s" }
		if total < 3600 { return "\(total / 60)m" }
		return "\(total / 3600)h \((total % 3600) / 60)m"
	}
}

extension View {
	/// The large rounded card surface used across the Agents screens.
	func agentSurface() -> some View {
		background(MaskinSurface.card, in: RoundedRectangle(cornerRadius: MaskinRadius.hero, style: .continuous))
			.overlay(
				RoundedRectangle(cornerRadius: MaskinRadius.hero, style: .continuous)
					.strokeBorder(MaskinSurface.line)
			)
			.clipShape(RoundedRectangle(cornerRadius: MaskinRadius.hero, style: .continuous))
	}
}


/// The name and kind of the item a run is for, as the overview shows it.
struct AgentItemInfo: Equatable {
	var kind: String
	var title: String
}

/// The status word under an agent's name, from the one label map.
struct AgentDisplayStateLabel: View {
	let state: AgentDisplayState

	var body: some View {
		let color: Color =
			switch state {
			case .working: MaskinStatus.colors(for: "running").fg
			case .queued, .idle: MaskinStatus.colors(for: "parked").fg
			case .waitingOnYou: MaskinColor.warningStrong
			case .disabled: MaskinStatus.colors(for: "blocked").fg
			case .failed: MaskinStatus.alert.fg
			}
		HStack(spacing: MaskinSpace.s2) {
			Circle().fill(color).frame(width: MaskinSpace.s3, height: MaskinSpace.s3)
			Text(state.label).maskinText(.caption).foregroundStyle(color)
		}
		.lineLimit(1)
		.fixedSize()
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("Status \(state.label)")
	}
}
