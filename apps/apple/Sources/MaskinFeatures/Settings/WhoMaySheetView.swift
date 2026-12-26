import MaskinCore
import SwiftUI

/// The Who may sheet for one thing: every rule that narrows what an agent may do with it, each in
/// the one sentence the For You card uses, with its scope and caps. Open a rule to change it. The
/// web sheet shows the same words.
struct WhoMaySheetView: View {
	let store: AccessPageStore
	let thing: AccessThing
	@State private var editing: EditorTarget?

	/// A rule being changed, or a new rule on one capability.
	struct EditorTarget: Identifiable {
		let capability: WhoMayCapability
		let rule: WhoMayRule?
		var id: String { "\(capability.kind)-\(rule?.id ?? "new")" }
	}

	var body: some View {
		NavigationStack {
			Group {
				if let data = store.whoMay {
					list(data)
				} else if let error = store.whoMayError {
					Text(error).foregroundStyle(.secondary).padding()
				} else {
					ProgressView()
				}
			}
			.navigationTitle("Who may use \(thing.name)")
			#if os(iOS)
				.navigationBarTitleDisplayMode(.inline)
			#endif
			.toolbar {
				ToolbarItem(placement: .confirmationAction) {
					Button("Close") { store.closeWhoMay() }
				}
			}
		}
		.sheet(item: $editing) { target in
			RuleEditorView(store: store, data: store.whoMay, target: target) { editing = nil }
		}
	}

	private func list(_ data: WhoMaySheetData) -> some View {
		List {
			Section {
				Text("The rules that narrow what an agent may do here. Each says who, to whom and how much.")
					.font(.footnote).foregroundStyle(.secondary)
				if !data.canEdit {
					Text("Only a person who is an admin or owner can change this.")
						.font(.footnote).foregroundStyle(.secondary)
				}
			}
			ForEach(data.capabilities) { capability in
				Section {
					if capability.rules.isEmpty {
						Text("No rules. Each agent follows its rung alone.").foregroundStyle(.secondary)
					}
					ForEach(capability.rules) { rule in
						Button {
							editing = EditorTarget(capability: capability, rule: rule)
						} label: {
							Text(rule.sentence).multilineTextAlignment(.leading)
						}
						.disabled(!capability.editable)
						.swipeActions {
							if capability.editable {
								Button("Remove", role: .destructive) {
									Task { await store.removeRule(rule) }
								}
							}
						}
					}
					if capability.editable {
						Button("Add a rule") {
							editing = EditorTarget(capability: capability, rule: nil)
						}
					}
				} header: {
					Text(capability.label)
				} footer: {
					if !capability.editable && data.canEdit {
						Text("The rules for this moved to the new access store. They show here but are not changed here yet.")
					}
				}
			}
			if let error = store.whoMayError {
				Section { Text(error).foregroundStyle(.red) }
			}
		}
		.settingsListStyle()
	}
}

/// The editor for one rule: agent, step, to whom, who started the run, and the two caps.
private struct RuleEditorView: View {
	let store: AccessPageStore
	let data: WhoMaySheetData?
	let target: WhoMaySheetView.EditorTarget
	let done: () -> Void

	@State private var agentId: String
	@State private var tier: String
	@State private var audience: String
	@State private var initiator: String
	@State private var maxAmount: String
	@State private var maxPerDay: String
	@State private var actionTypes: Set<String>
	@State private var saving = false

	private static let any = ""

	init(
		store: AccessPageStore, data: WhoMaySheetData?, target: WhoMaySheetView.EditorTarget,
		done: @escaping () -> Void
	) {
		self.store = store
		self.data = data
		self.target = target
		self.done = done
		let rule = target.rule
		_agentId = State(initialValue: rule?.agentId ?? Self.any)
		_tier = State(initialValue: rule?.tier ?? target.capability.tiers.first ?? "ask")
		_audience = State(initialValue: rule?.audience ?? Self.any)
		_initiator = State(initialValue: rule?.initiator ?? Self.any)
		_maxAmount = State(initialValue: rule?.maxAmount.map { String($0) } ?? "")
		_maxPerDay = State(initialValue: rule?.maxPerDay.map { String($0) } ?? "")
		_actionTypes = State(initialValue: Set(rule?.actionTypes ?? []))
	}

	private var amount: Double? { Double(maxAmount.trimmingCharacters(in: .whitespaces)) }
	private var perDay: Int? { Int(maxPerDay.trimmingCharacters(in: .whitespaces)) }

	/// A cap left empty is no limit. A cap typed must be above zero, and the daily one a whole number.
	private var capsValid: Bool {
		let amountOk = maxAmount.trimmingCharacters(in: .whitespaces).isEmpty || (amount ?? 0) > 0
		let dayOk = maxPerDay.trimmingCharacters(in: .whitespaces).isEmpty || (perDay ?? 0) > 0
		return amountOk && dayOk
	}

	var body: some View {
		NavigationStack {
			Form {
				Picker("Agent", selection: $agentId) {
					Text("Every agent").tag(Self.any)
					ForEach(data?.agents ?? []) { agent in Text(agent.name).tag(agent.id) }
				}
				Picker("What happens", selection: $tier) {
					ForEach(target.capability.tiers, id: \.self) { Text(WhoMayWords.tier($0)).tag($0) }
				}
				if target.capability.scopes.audience {
					Picker("To whom", selection: $audience) {
						Text("Anyone").tag(Self.any)
						ForEach(WhoMayWords.audiences, id: \.self) {
							Text(WhoMayWords.audience($0)).tag($0)
						}
					}
				}
				if target.capability.scopes.initiator {
					Picker("Who started the run", selection: $initiator) {
						Text("Whoever started it").tag(Self.any)
						ForEach(WhoMayWords.initiators, id: \.self) {
							Text(WhoMayWords.initiator($0)).tag($0)
						}
					}
				}
				Section {
					TextField("Most for one action", text: $maxAmount)
					TextField("Most a day", text: $maxPerDay)
						#if os(iOS)
							.keyboardType(.numberPad)
						#endif
				} footer: {
					Text(
						capsValid
							? "Leave a limit empty for no limit."
							: "Limits must be above zero, and the daily limit a whole number.")
				}
				Section {
					ForEach(WhoMayWords.actionTypes, id: \.self) { type in
						Toggle(
							WhoMayWords.actionType(type),
							isOn: Binding(
								get: { actionTypes.contains(type) },
								set: { on in
									if on { actionTypes.insert(type) } else { actionTypes.remove(type) }
								}))
					}
				} header: {
					Text("Only these actions")
				} footer: {
					Text("Tick none for every action.")
				}
			}
			.navigationTitle(target.rule == nil ? "New rule" : "Change this rule")
			#if os(iOS)
				.navigationBarTitleDisplayMode(.inline)
			#endif
			.toolbar {
				ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: done) }
				ToolbarItem(placement: .confirmationAction) {
					Button("Save") { Task { await save() } }
						.disabled(saving || !capsValid)
				}
			}
		}
	}

	private func save() async {
		saving = true
		let draft = WhoMayRuleDraft(
			kind: target.capability.kind,
			agentId: agentId == Self.any ? nil : agentId,
			tier: tier,
			audience: audience == Self.any ? nil : audience,
			initiator: initiator == Self.any ? nil : initiator,
			maxAmount: amount,
			maxPerDay: perDay,
			actionTypes: actionTypes.isEmpty
				? nil : WhoMayWords.actionTypes.filter { actionTypes.contains($0) },
			replaces: target.rule)
		let saved = await store.saveRule(draft)
		saving = false
		if saved { done() }
	}
}
