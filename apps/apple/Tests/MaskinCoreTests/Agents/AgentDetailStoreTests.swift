import Foundation
import Testing

@testable import MaskinCore

@Suite("AgentDetailStore")
@MainActor
struct AgentDetailStoreTests {
	private func make(
		_ profile: AgentProfile = agentProfile(), sessions: [AgentSession] = []
	) async -> (AgentDetailStore, FakeAgentDetailAPI) {
		let api = FakeAgentDetailAPI(profile, sessions: sessions)
		let store = AgentDetailStore(agentID: profile.id, api: api, events: nil)
		await store.refresh()
		return (store, api)
	}

	@Test("loads profile and sessions")
	func load() async {
		let (store, _) = await make(sessions: [agentSession("s1", actor: "forge")])
		#expect(store.phase == .loaded)
		#expect(store.profile?.name == "Forge")
		#expect(store.profile?.role == "Ships fixes")
		#expect(store.profile?.tools.map(\.name) == ["github"])
		#expect(store.sessions.count == 1)
		#expect(store.status == .idle)
	}

	@Test("run sends the trimmed prompt and the agent becomes working")
	func run() async {
		let (store, api) = await make()
		#expect(await store.run(prompt: "  fix the build \n"))
		#expect(await api.runPrompts == ["fix the build"])
		#expect(store.status == .running)
		#expect(store.liveSession?.id == "new")
		#expect(store.busy == nil)
	}

	@Test("a blank prompt runs with the default instructions")
	func runBlank() async {
		let (store, api) = await make()
		await store.run(prompt: "   ")
		#expect(await api.runPrompts == [nil])
	}

	@Test("run rolls back and reports when the server refuses")
	func runRollback() async {
		let (store, api) = await make()
		await api.fail(next: "This agent can't run right now.")
		#expect(await store.run(prompt: "x") == false)
		#expect(store.status == .idle)
		#expect(store.notice == "This agent can't run right now.")
		#expect(store.busy == nil)
	}

	@Test("the optimistic state is visible while the request is in flight")
	func optimistic() async {
		let (store, api) = await make(agentProfile(state: .running), sessions: [agentSession("s1", actor: "forge", status: "running")])
		await api.setDelay(.milliseconds(300))
		let task = Task { await store.pause() }
		#expect(await eventually { store.busy == .pause })
		#expect(store.status == .paused)
		#expect(store.liveSession?.isPaused == true)
		#expect(store.canPause == false)
		#expect(await task.value)
		#expect(store.status == .paused)
	}

	@Test("pause rolls back to running when refused")
	func pauseRollback() async {
		let (store, api) = await make(agentProfile(state: .running), sessions: [agentSession("s1", actor: "forge", status: "running")])
		await api.fail(next: "Couldn't pause the agent.")
		#expect(await store.pause() == false)
		#expect(store.status == .running)
		#expect(store.sessions.first?.status == "running")
		#expect(store.notice == "Couldn't pause the agent.")
	}

	@Test("a paused agent resumes through run")
	func resume() async {
		let (store, api) = await make(agentProfile(state: .paused))
		#expect(store.canRun)
		#expect(store.canPause == false)
		await store.run(prompt: nil)
		#expect(await api.runPrompts == [nil])
		#expect(store.status == .running)
	}

	@Test("reset is only offered for system agents")
	func resetGate() async {
		let (user, userAPI) = await make(agentProfile(system: false))
		#expect(user.canReset == false)
		#expect(await user.reset() == false)
		#expect(await userAPI.resetCalls == 0)
		let (system, systemAPI) = await make(agentProfile("coach", system: true))
		#expect(await system.reset())
		#expect(await systemAPI.resetCalls == 1)
	}

	@Test("reset failure leaves the profile as it was")
	func resetRollback() async {
		let (store, api) = await make(agentProfile("coach", state: .failed, system: true))
		await api.fail(next: "Only built-in agents can be reset.")
		#expect(await store.reset() == false)
		#expect(store.profile?.storedState == .failed)
		#expect(store.notice == "Only built-in agents can be reset.")
	}

	@Test("stopping a session removes it from the live set; failure restores it")
	func stop() async {
		let (store, api) = await make(agentProfile(state: .running), sessions: [agentSession("s1", actor: "forge", status: "running")])
		await api.fail(next: "Couldn't stop the session.")
		#expect(await store.stopSession("s1") == false)
		#expect(store.sessions.first?.status == "running")
		#expect(store.notice == "Couldn't stop the session.")
		store.notice = nil
		await api.set(profile: agentProfile(state: .idle))
		#expect(await store.stopSession("s1"))
		#expect(await api.stopped == ["s1"])
		#expect(store.liveSession == nil)
	}

	@Test("only live sessions can be stopped")
	func stopFinished() async {
		let (store, api) = await make(sessions: [agentSession("s1", actor: "forge", status: "completed")])
		#expect(await store.stopSession("s1") == false)
		#expect(await api.stopped.isEmpty)
	}

	@Test("a session event for this agent refetches")
	func live() async {
		let api = FakeAgentDetailAPI(agentProfile())
		let hub = scriptedHub([conversationFrame(1, conversation: "s1", action: "updated", entity: "session")])
		let store = AgentDetailStore(agentID: "forge", api: api, events: hub)
		await store.start()
		await api.set(sessions: [agentSession("s1", actor: "forge", status: "running")])
		hub.connect(workspaceId: "w1")
		#expect(await eventually { store.status == .running })
		store.stop()
	}

	@Test("a failed first load shows the error")
	func failedLoad() async {
		struct Down: AgentDetailAPI {
			func profile(agentID: String) async throws -> AgentProfile { throw AgentsError("nope") }
			func sessions(agentID: String, limit: Int) async throws -> [AgentSession] { [] }
			func run(agentID: String, prompt: String?, idempotencyKey: String) async throws -> AgentStatus { .idle }
			func pause(agentID: String, idempotencyKey: String) async throws -> AgentStatus { .idle }
			func reset(agentID: String, idempotencyKey: String) async throws -> AgentStatus { .idle }
			func stop(sessionID: String, idempotencyKey: String) async throws {}
		}
		let store = AgentDetailStore(agentID: "x", api: Down(), events: nil)
		await store.refresh()
		#expect(store.phase == .failed("nope"))
	}

	@Test("retrying a run after a lost response reuses the idempotency key")
	func runKeyReused() async {
		let (store, api) = await make()
		await api.setDropNextResponse(true)
		#expect(await store.run(prompt: "go") == false)
		#expect(await store.run(prompt: "go"))
		let keys = await api.keys
		#expect(keys.count == 2)
		#expect(keys[0] == keys[1])
	}

	@Test("a finished run gets a fresh key next time, and pause carries a key")
	func keysAreFreshAfterSuccess() async {
		let (store, api) = await make()
		#expect(await store.run(prompt: "a"))
		#expect(await store.pause())
		#expect(await store.run(prompt: "a"))
		let keys = await api.keys
		#expect(keys.count == 3)
		#expect(Set(keys).count == 3)
	}
}

@Suite("AgentDetailStore enable, disable, retry and workload")
@MainActor
struct AgentDetailOverviewTests {
	private func make(
		_ profile: AgentProfile = agentProfile(), sessions: [AgentSession] = []
	) async -> (AgentDetailStore, FakeAgentDetailAPI) {
		let api = FakeAgentDetailAPI(profile, sessions: sessions)
		let store = AgentDetailStore(agentID: profile.id, api: api, events: nil)
		await store.refresh()
		return (store, api)
	}

	@Test("Disable is offered while working and Enable while disabled, never both")
	func offers() async {
		let (working, _) = await make(sessions: [agentSession("s", actor: "forge", status: "running")])
		#expect(working.canDisable && !working.canEnable)
		_ = await working.disable()
		#expect(working.status == .paused)
		#expect(working.canEnable && !working.canDisable)
		_ = await working.enable()
		#expect(working.status == .running)
	}

	@Test("an idle agent offers neither, so Enable can never start an unasked run")
	func idleOffersNeither() async {
		let (store, api) = await make()
		#expect(!store.canDisable && !store.canEnable)
		#expect(await store.enable() == false)
		#expect(await api.runPrompts.isEmpty)
	}

	@Test("retry starts again from the failed session's own prompt")
	func retry() async {
		let failed = agentSession("f", actor: "forge", status: "failed", prompt: "Fix the 502")
		let (store, api) = await make(sessions: [failed])
		#expect(failed.canRetry)
		_ = await store.retry(failed)
		#expect(await api.runPrompts == ["Fix the 502"])
	}

	@Test("labels: a queued run reads Queued, never Working")
	func labels() {
		let sessions = ["running", "snapshotting", "queued", "pending", "starting", "waiting_for_input", "completed", "failed", "stopped", "user_stopped"]
			.map { agentSession($0, actor: "x", status: $0) }
		#expect(
			sessions.map(\.stateLabel)
				== ["Working", "Working", "Queued", "Queued", "Queued", "Waiting on you", "Done", "Failed", "Stopped", "Stopped"])
	}

	@Test("the workload splits working runs from the queue, oldest queued first")
	func workload() async {
		let (store, api) = await make(sessions: [agentSession("run", actor: "forge", status: "running", at: 0)])
		await api.set(
			active: [
				agentSession("q2", actor: "forge", status: "queued", at: 20),
				agentSession("run", actor: "forge", status: "running", at: 0),
				agentSession("q1", actor: "forge", status: "pending", at: 10),
				agentSession("q3", actor: "forge", status: "queued", at: 30),
				agentSession("q4", actor: "forge", status: "queued", at: 40),
			])
		await store.refresh()
		let load = store.workload
		#expect(load.working.map(\.id) == ["run"])
		#expect(load.queued.map(\.id) == ["q1", "q2", "q3", "q4"])
		#expect(load.queuePreview.map(\.id) == ["q1", "q2", "q3"])
		#expect(load.queueCount == 4)
		#expect(load.queueLine(now: agentT0.addingTimeInterval(10 * 60)) == "4 queued · oldest 9m")
		#expect(store.displayState == .working)
	}

	@Test("queued with nothing running reads Queued, and an empty queue says so")
	func queuedOnly() async {
		let (store, api) = await make()
		await api.set(active: [agentSession("q", actor: "forge", status: "queued", at: 5)])
		await store.refresh()
		#expect(store.displayState == .queued)
		#expect(store.workload.working.isEmpty)
		await api.set(active: [])
		await store.refresh()
		#expect(store.displayState == .idle)
		#expect(store.workload.queueLine() == "Nothing queued")
	}

	@Test("an active row takes the item and last step from the history row")
	func enrich() async {
		var detail = agentSession("run", actor: "forge", status: "running", at: 0, prompt: "Fix the importer", stepAt: 810)
		detail.initiatedFromObjectID = "task-1"
		let (store, api) = await make(sessions: [detail])
		await api.set(active: [AgentSession(id: "run", actorID: "forge", status: "running")])
		await store.refresh()
		let now = store.workload.working.first
		#expect(now?.initiatedFromObjectID == "task-1")
		#expect(now?.prompt == "Fix the importer")
		#expect(store.workload.itemIDs == ["task-1"])
		#expect(now?.nowLine(now: agentT0.addingTimeInterval(14 * 60 + 10)) == "Running for 14m · last step 40s ago")
	}

	@Test("Recent shows twelve, Load more adds twelve and fetches when what is held runs out")
	func recentPaging() async {
		let rows = (0..<70).map { agentSession("s\($0)", actor: "forge", status: "completed", at: Double(-$0)) }
		let (store, api) = await make(sessions: rows)
		await api.set(active: [], total: 70)
		await store.refresh()
		#expect(store.visibleRecent.count == 12)
		#expect(store.recentFooter == "Showing 12 of 70")
		#expect(store.canLoadMore)
		await store.loadMore()
		#expect(store.visibleRecent.count == 24)
		await store.loadMore()
		#expect(store.visibleRecent.count == 36)
		#expect(store.sessions.count == 60)
		await store.loadMore()
		await store.loadMore()
		await store.loadMore()
		#expect(store.visibleRecent.count == 70)
		#expect(!store.canLoadMore)
	}

	@Test("a queued run can be stopped, and comes back if the server refuses")
	func stopQueued() async {
		let (store, api) = await make()
		await api.set(active: [agentSession("q", actor: "forge", status: "queued", at: 5)])
		await store.refresh()
		await api.fail(next: "nope")
		#expect(await store.stopSession("q") == false)
		#expect(store.workload.queued.map(\.id) == ["q"])
		#expect(await store.stopSession("q"))
		#expect(await api.stopped == ["q"])
	}

	@Test("a disabled agent reads Disabled")
	func disabledLabel() async {
		let (store, _) = await make(agentProfile(state: .paused))
		#expect(store.displayState == .disabled)
	}

	@Test("the Setup row counts skills and tools, singular for one")
	func setupSummary() {
		let one = AgentProfile(id: "a", name: "A", tools: [AgentTool(name: "github")], skills: ["triage"])
		#expect(one.setupSummary == "1 skill · 1 tool")
		let many = AgentProfile(
			id: "b", name: "B", tools: [AgentTool(name: "x"), AgentTool(name: "y")], skills: ["a", "b", "c"])
		#expect(many.setupSummary == "3 skills · 2 tools")
		#expect(AgentProfile(id: "c", name: "C").setupSummary == "0 skills · 0 tools")
	}
}
