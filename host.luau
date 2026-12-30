--!strict
-- OMP Merge Queue — Tern Host Runtime:
-- 1. Offers statusbar widget `omp-merge/queue` with 4ms pure memory render & quick action hover card.
-- 2. Defines native 4-tab split-view block `omp-merge.queue` (Active / All / Kanban TODO / Worktrees) with main-worktree write routing & prompt_op bridge.
-- 3. Defines native exact-range diff block `omp-merge.diff` using `ui.node("diff")` with `ui.code` fallback.
-- 4. Calls `scripts/merge_queue_cli.py` via Python 3 stdlib `sqlite3` (zero daemon, WAL + BEGIN IMMEDIATE).

local ui = tern.ui
local t = tern.i18n.t

-- ==========================================================================
-- Types
-- ==========================================================================

type SensitiveRule = {
	pattern: string,
	name: string,
	description: string,
	source: string, -- "default" | "custom" | "imported"
}

type SensitiveMatchItem = {
	file: string,
	rules: { string },
	rule_details: { SensitiveRule }?,
}

type JudgeThresholds = {
	review_pct: number,
	tests_pct: number,
	sensitive_pct: number,
}

type ReviewDetailSnapshot = {
	decision_source: string?,
	judge_model: string?,
	judge_policy: string?,
	thresholds: { review_pct: number?, tests_pct: number?, sensitive_pct: number? }?,
	scores: { review: number?, tests: number?, sensitive: number? }?,
	passed: { review: boolean?, tests: boolean?, sensitive: boolean? }?,
	sensitive_applicable: boolean?,
	sensitive_hits: { string }?,
	sensitive_matches: { SensitiveMatchItem }?,
	risk_route: string?,
	verdict: string?,
	outcome: string?,
	reason: string?,
	suggested_evidence: string?,
	round: number?,
	max_rounds: number?,
	remaining_rounds: number?,
	human_override: boolean?,
	reviewed_at: number?,
}

type QueueMeta = {
	paused: boolean,
	pause_reason: string,
	target_branch: string,
	verify_cmd: string,
	member_agent: string,
	member_fast: string?,
	judge_model: string,
	judge_policy: string?,
	judge_review_pct: number?,
	judge_tests_pct: number?,
	judge_sensitive_pct: number?,
	effective_judge_thresholds: JudgeThresholds?,
	config_version: number?,
	todo_auto_dispatch: boolean,
	todo_cooldown_sec: number,
	todo_file: string?,
	stale_lock_ttl_sec: number?,
	max_rounds: number,
	blocked_globs: { string },
	sensitive_rules: { SensitiveRule }?,
	merge_strategy: string,
	round_policy: string?,
	pre_review_enabled: boolean?,
	pre_review_required: boolean?,
	watchdog_enabled: boolean?,
	resource_build_slots: number?,
	resource_regression_exclusive: boolean?,
}

type QueueCounts = {
	queued: number,
	running: number,
	blocked: number,
	rework: number,
	merged: number,
	active: number,
	total: number,
	peers_online: number,
	worktrees: number,
}

type PeerItem = {
	worktree_key: string,
	worktree_path: string,
	branch: string,
	role: string,
	omp_pid: number?,
	pid: number?,
	agent: string?,
	member_budget: number?,
	online: boolean,
	session_id: string?,
	active_task_id: number?,
	active_task_title: string?,
	active_mr_id: number?,
	tern_pane: number?,
	agent_state: string,
	head_sha: string,
	short_sha: string,
	dirty: boolean,
	updated_at: number,
	exists_in_git: boolean?,
	dispatchable: boolean?,
	ineligible_reason: string?,
	state_changed_at: number?,
}

type MergeRequestRef = {
	id: number,
	source_branch: string,
	source_worktree: string,
	head_sha: string,
	base_sha: string,
	status: string,
}

type MergeRequestItem = MergeRequestRef & {
	target_branch: string,
	short_sha: string,
	round: number,
	max_rounds: number,
	summary: string,
	test_notes: string,
	changed_files: { string },
	sensitive_hits: { string },
	sensitive_matches: { SensitiveMatchItem }?,
	review_detail: ReviewDetailSnapshot?,
	conflict_status: string,
	review_feedback: string,
	verify_log: string,
	pre_merge_main_sha: string,
	merged_sha: string,
	human_override: boolean,
	claimed_by_pid: number?,
	diff_cmd: string,
	todo_task_id: number?,
	blocked_reason: string?,
	rework_category: string?,
	budget_snapshot: { [string]: any }?,
	open_findings: { { [string]: any } }?,
	resolved_findings: { { [string]: any } }?,
	chain_history: { { [string]: any } }?,
	created_at: number,
	updated_at: number,
}

type AuditEventItem = {
	id: number,
	request_id: number?,
	actor: string,
	action: string,
	from_status: string?,
	to_status: string?,
	detail: string,
	created_at: number,
}

type TodoProgress = {
	pending: number,
	in_progress: number,
	in_review: number,
	blocked: number,
	done: number,
}

type TodoCounts = TodoProgress & {
	untracked: number,
}

type TodoTaskItem = {
	id: number,
	title: string,
	body: string,
	status: string,
	source_column: string,
	assigned_branch: string,
	assigned_worktree: string,
	merge_request_id: number?,
	merge_request: MergeRequestRef?,
	origin: string,
	note: string,
	board_dirty: any?,
	created_at: number,
	updated_at: number,
	completed_at: number?,
}

type TodoCardItem = {
	line_no: number,
	title: string,
	body: string,
	column: string,
	fingerprint: string,
}

type EligibleWorktreeItem = {
	worktree_key: string,
	worktree_path: string,
	branch: string,
	omp_pid: number?,
	head_sha: string,
	short_sha: string,
}

type TodoSnapshot = {
	exists: boolean,
	todo_file: string,
	tracked_warning: string,
	auto_dispatch: boolean,
	cooldown_sec: number,
	counts: TodoCounts?,
	progress: TodoProgress?,
	manual_cards: { TodoCardItem }?,
	tasks: { TodoTaskItem }?,
	untracked_cards: { TodoCardItem }?,
	pending_cards: { TodoCardItem }?,
	eligible_worktrees: { EligibleWorktreeItem }?,
}

type TodoListEntry = {
	key: string,
	lane: string,
	kind: string, -- "task" | "card" (dispatchable) | "manual" (read only)
	task: TodoTaskItem?,
	card: TodoCardItem?,
}

type TodoBoard = {
	lanes: { [string]: { TodoListEntry } },
	entries: { TodoListEntry },
	counts: { [string]: number },
	total: number,
}

type QueueSnapshot = {
	ok: boolean,
	is_git: boolean,
	initialized: boolean,
	repo_name: string?,
	toplevel: string?,
	common_dir: string?,
	db_path: string?,
	has_multiple_worktrees: boolean?,
	diff_block: string?,
	worktrees: { any }?,
	meta: QueueMeta?,
	counts: QueueCounts?,
	peers: { PeerItem }?,
	requests: { MergeRequestItem }?,
	events: { AuditEventItem }?,
	config_events: { AuditEventItem }?,
	default_blocked_globs: { string }?,
	todo: TodoSnapshot?,
	observability: { [string]: any }?,
	stats: { [string]: any }?,
	error: string?,
}

type AutoDraft = {
	judge_policy: string,
	judge_review_pct: number,
	judge_tests_pct: number,
	judge_sensitive_pct: number,
	sensitive_rules: { SensitiveRule },
	target_branch: string,
	verify_cmd: string,
	max_rounds: number,
	merge_strategy: string,
	todo_auto_dispatch: boolean,
	todo_cooldown_sec: number,
	member_agent: string,
	member_fast: string,
	round_policy: string,
	pre_review_enabled: boolean,
	pre_review_required: boolean,
	watchdog_enabled: boolean,
	resource_build_slots: number,
	resource_regression_exclusive: boolean,
	base_version: number,
}

type AutoBatchPreview = {
	added: number,
	duplicate: number,
	modified: number,
	removed: number,
	invalid: number,
	incoming: { SensitiveRule },
	conflicts: { string },
	conflict_resolution: string, -- "keep" | "incoming"
}

type AutoPendingConfirm = {
	kind: string, -- "save" | "reset" | "import"
	patch_json: string?,
	import_json: string?,
	import_mode: string?,
	accept_verify_cmd: boolean?,
	verify_cmd_pending: string?,
	suggested_judge_model: string?,
	conflicts: { string }?,
	conflict_resolution: string?,
	diff_lines: { string },
	weakening_reasons: { string },
	diagnostics: { string },
	expected_version: number,
}

type SensitiveTestResult = {
	query: string,
	mode: string, -- "saved" | "draft"
	hits: { string },
	matches: { SensitiveMatchItem },
	threshold_pct: number,
}

type MemberChoice = { pane: string, session: string, title: string }
type MemberDiag = { pane: string, error: string }
type MembersByTree = { [string]: { MemberChoice } }
type MembersDiagByTree = { [string]: { MemberDiag } }
type MemberPicker = {
	key: string,
	branch: string,
	common: string,
	owner: string?,
	choices: { MemberChoice }?,
	diagnostics: { MemberDiag }?,
}

type QueueBlockState = {
	cx: BlockCx,
	cwd: string,
	tab: string, -- "active" | "all" | "todo" | "peers"
	selected_id: number?,
	selected_todo_key: string?,
	board: TodoBoard,
	selected_peer_key: string?,
	member_picker: MemberPicker?,
	more_peer_key: string?,
	automation: boolean?,
	auto_section: string?,
	auto_draft: AutoDraft?,
	auto_show_diff: boolean?,
	auto_sens_search: string?,
	auto_sens_source: string?,
	auto_sens_expanded: string?,
	auto_batch_preview: AutoBatchPreview?,
	auto_pending_confirm: AutoPendingConfirm?,
	auto_sensitive_test: SensitiveTestResult?,
	auto_test_use_draft: boolean?,
	auto_export_json: string?,
	auto_export_version: number?,
	auto_export_loading: boolean?,
	judge_candidate: string?,
	bind_progress: string?,
	bind_report: string?,
	sizes: { number },
	snap: QueueSnapshot?,
	loading: boolean,
	busy_op: boolean,
	error_msg: string?,
}

type DirRefreshState = {
	in_flight: boolean,
	pending: boolean,
	pending_cwd: string,
	debounce_timer: boolean,
	waiters: { (snap: QueueSnapshot?, err: string?) -> () },
	next_waiters: { (snap: QueueSnapshot?, err: string?) -> () },
}

type DiffCommitItem = {
	sha: string,
	short_sha: string,
	subject: string,
}

type DiffFileItem = {
	path: string,
	status: string,
	added: number?,
	deleted: number?,
	binary: boolean?,
	sensitive: boolean?,
}

type DiffPayload = {
	ok: boolean,
	base_sha: string?,
	head_sha: string?,
	short_range: string?,
	commits: { DiffCommitItem }?,
	files: { DiffFileItem }?,
	selected_file: string?,
	patch: string?,
	truncated: boolean?,
	total_files: number?,
	error: string?,
}

type DiffPatchCacheEntry = {
	patch: string,
	truncated: boolean,
}

type DiffBlockState = {
	cx: BlockCx,
	cwd: string,
	active_repo: string,
	repo_fallback: string,
	base_sha: string,
	head_sha: string,
	branch: string,
	req_id: string,
	diff_mode: string, -- "auto" | "unified" | "split"
	sizes: { number },
	files: { DiffFileItem },
	commits: { DiffCommitItem },
	short_range: string,
	total_files: number,
	selected_file: string,
	patch: string,
	truncated: boolean,
	patch_cache: { [string]: DiffPatchCacheEntry },
	loading: boolean,
	loading_patch: boolean,
	error_msg: string?,
	request_seq: number,
}

-- ==========================================================================
-- Paths, Helpers & Python Discovery
-- ==========================================================================

local KV_SPLIT_SIZES = "pref_queue_split_sizes"
local KV_DIFF_SPLIT_SIZES = "pref_diff_split_sizes"
local KV_DIFF_MODE = "pref_diff_mode"

local function norm_slashes(p: string): string
	return (string.gsub(p, "\\", "/"))
end

local function norm_key(p: string): string
	local s = string.lower(norm_slashes(p))
	while #s > 1 and string.sub(s, -1) == "/" do
		s = string.sub(s, 1, -2)
	end
	return s
end

local function repo_short_name(p: string): string
	local s = norm_slashes(p)
	return string.match(s, "([^/]+)$") or s
end

local function url_encode(s: string): string
	return (string.gsub(s, "([^%w%-_%.~])", function(c)
		return string.format("%%%02X", string.byte(c))
	end))
end

local function resolve_main_worktree_cwd_from_snap(snap: QueueSnapshot?): string?
	-- peers also contains historical worktrees, whose paths may now belong to another repo.
	if not snap or not snap.meta or not snap.worktrees then
		return nil
	end
	for _, wt in snap.worktrees do
		if wt.branch == snap.meta.target_branch and type(wt.path) == "string" and wt.path ~= "" then
			return wt.path
		end
	end
	return nil
end

local function resolve_main_worktree_cwd(state: QueueBlockState): string?
	return resolve_main_worktree_cwd_from_snap(state.snap)
end

local function build_diff_href(
	state: QueueBlockState,
	worktree_path: string,
	base_sha: string?,
	head_sha: string?,
	branch: string?,
	req_id: (number | string)?
): string
	local href = "tern-omp-merge:diff?cwd=" .. url_encode(worktree_path)
	local snap = state.snap
	if snap and type(snap.diff_block) == "string" and snap.diff_block ~= "" then
		href = href .. "&block=" .. url_encode(snap.diff_block)
	end
	if type(base_sha) == "string" and base_sha ~= "" then
		href = href .. "&base=" .. url_encode(base_sha)
	end
	if type(head_sha) == "string" and head_sha ~= "" then
		href = href .. "&head=" .. url_encode(head_sha)
	end
	if type(branch) == "string" and branch ~= "" then
		href = href .. "&branch=" .. url_encode(branch)
	end
	if req_id ~= nil then
		local rid = tostring(req_id)
		if rid ~= "" then
			href = href .. "&req_id=" .. url_encode(rid)
		end
	end
	local repo_fallback = resolve_main_worktree_cwd(state)
		or (if snap and type(snap.toplevel) == "string" and snap.toplevel ~= "" then snap.toplevel else nil)
		or state.cwd
	if type(repo_fallback) == "string" and repo_fallback ~= "" then
		href = href .. "&repo=" .. url_encode(repo_fallback)
	end
	return href
end

local function build_prompt_op_href(state: QueueBlockState, op: string, params: { [string]: string }): string
	params.common_dir = if state.snap then state.snap.common_dir or "" else ""
	params.pane = tostring(state.cx.pane)
	local parts: { string } = { "op=" .. url_encode(op) }
	for k, v in params do
		if v ~= "" then
			table.insert(parts, url_encode(k) .. "=" .. url_encode(v))
		end
	end
	return "tern-omp-merge:prompt_op?" .. table.concat(parts, "&")
end

local function get_pref_sizes(fallback: { number }?): { number }
	local ok, v = pcall(tern.kv.get, KV_SPLIT_SIZES)
	if ok and type(v) == "table" and #v == 2 and type(v[1]) == "number" and type(v[2]) == "number" then
		return { v[1], v[2] }
	end
	if type(fallback) == "table" and #fallback == 2 then
		return fallback
	end
	return { 0.44, 0.56 }
end

local function set_pref_sizes(sizes: { number })
	if type(sizes) == "table" and #sizes == 2 and type(sizes[1]) == "number" and type(sizes[2]) == "number" then
		pcall(tern.kv.set, KV_SPLIT_SIZES, { sizes[1], sizes[2] })
	end
end

local cached_python_exe: string? = nil

local function resolve_python_exe(): string
	if cached_python_exe ~= nil then
		return cached_python_exe
	end
	local env_py = tern.getenv("OMP_MERGE_PYTHON")
	if env_py and env_py ~= "" and tern.fs.exists(env_py) then
		cached_python_exe = env_py
		return env_py
	end
	local candidates: { string } = {}
	local localapp = tern.getenv("LOCALAPPDATA")
	if localapp and localapp ~= "" then
		local la = norm_slashes(localapp)
		table.insert(candidates, la .. "/Programs/Python/Python312/python.exe")
		table.insert(candidates, la .. "/Programs/Python/Python311/python.exe")
		table.insert(candidates, la .. "/Programs/Python/Python313/python.exe")
	end
	local up = tern.getenv("USERPROFILE")
	if up and up ~= "" then
		local u = norm_slashes(up)
		table.insert(candidates, u .. "/AppData/Local/Programs/Python/Python312/python.exe")
		table.insert(candidates, u .. "/AppData/Local/Programs/Python/Python311/python.exe")
	end
	for _, c in candidates do
		if tern.fs.exists(c) then
			cached_python_exe = c
			return c
		end
	end
	cached_python_exe = "python"
	return "python"
end

local function cli_script_path(): string
	return norm_slashes(tern.plugin.dir) .. "/scripts/merge_queue_cli.py"
end

-- ==========================================================================
-- Global Host State & CLI Runner
-- ==========================================================================

local running_blocks: { [number]: QueueBlockState } = {}
-- Shared busy state only; reserve-resume holds the cross-process launch lease.
local resuming: { [string]: boolean } = {}
local running_diff_blocks: { [number]: DiffBlockState } = {}
local snapshots_by_dir: { [string]: QueueSnapshot } = {}
local dir_refresh_states: { [string]: DirRefreshState } = {}
local active_widget_cwd: string = ""
local active_snapshot: QueueSnapshot? = nil
local poll_in_flight = false
local poll_timer_active = false

local ACTIVE_SET: { [string]: boolean } = {
	QUEUED = true,
	REVIEWING = true,
	CHANGES_REQUESTED = true,
	BLOCKED_HUMAN = true,
	APPROVED = true,
	MERGING = true,
	VERIFYING = true,
}

local function can_reject_request(status: string): boolean
	return status ~= "MERGED"
		and status ~= "REJECTED"
		and status ~= "SUPERSEDED"
		and status ~= "MERGING"
		and status ~= "VERIFYING"
end

local function can_unbind_todo_task(task: TodoTaskItem): boolean
	if task.status == "DONE" or task.status == "CANCELLED" then
		return false
	end
	return (type(task.assigned_branch) == "string" and task.assigned_branch ~= "") or task.status ~= "PENDING"
end

local function is_board_dirty(task: TodoTaskItem): boolean
	return task.board_dirty == true or task.board_dirty == 1
end

local function status_tone(st: string): string
	if st == "BLOCKED_HUMAN" or st == "REJECTED" then
		return "error"
	elseif st == "CHANGES_REQUESTED" then
		return "warning"
	elseif st == "REVIEWING" or st == "MERGING" or st == "VERIFYING" then
		return "accent"
	elseif st == "QUEUED" or st == "APPROVED" then
		return "info"
	elseif st == "MERGED" then
		return "success"
	end
	return "muted"
end

local function status_label(st: string): string
	local key = "queue.status_" .. st
	if tern.i18n.has(key) then
		return t(key)
	end
	return st
end

local function blocked_reason_label(reason: string?): string
	if reason == "ROUND_LIMIT" then
		return t("queue.br_ROUND_LIMIT")
	elseif reason == "PRE_REVIEW_LIMIT" then
		return t("queue.br_PRE_REVIEW_LIMIT")
	elseif reason == "EVIDENCE_LIMIT" then
		return t("queue.br_EVIDENCE_LIMIT")
	elseif reason == "NO_PROGRESS" then
		return t("queue.br_NO_PROGRESS")
	elseif reason == "SAFETY_RISK" then
		return t("queue.br_SAFETY_RISK")
	elseif reason == "USER_DECISION" then
		return t("queue.br_USER_DECISION")
	elseif reason == "MERGE_CONFLICT" then
		return t("queue.br_MERGE_CONFLICT")
	elseif reason == "VERIFY_FAILED" then
		return t("queue.br_VERIFY_FAILED")
	elseif reason == "INFRASTRUCTURE_FAILURE" then
		return t("queue.br_INFRASTRUCTURE_FAILURE")
	elseif reason == "PERMISSION_REQUIRED" then
		return t("queue.br_PERMISSION_REQUIRED")
	end
	return if type(reason) == "string" and reason ~= "" then reason else "-"
end

local function is_safety_blocked_req(req: MergeRequestItem): boolean
	local br = req.blocked_reason or ""
	return br == "SAFETY_RISK" or br == "USER_DECISION"
end

local function is_hard_safety_req(req: MergeRequestItem): boolean
	return (req.blocked_reason or "") == "SAFETY_RISK"
end

local function is_round_exhausted_for_requeue(state: QueueBlockState, req: MergeRequestItem): boolean
	local br = req.blocked_reason or ""
	if br == "ROUND_LIMIT" then
		return true
	end
	local rpol = if state.snap and state.snap.meta then state.snap.meta.round_policy else nil
	return rpol ~= "categorized" and req.round > req.max_rounds
end

local function todo_status_tone(st: string): string
	if st == "BLOCKED" then
		return "error"
	elseif st == "ASSIGNED" or st == "IN_PROGRESS" or st == "IN_REVIEW" then
		return "accent"
	elseif st == "PENDING" or st == "UNTRACKED" then
		return "info"
	elseif st == "DONE" then
		return "success"
	end
	return "muted"
end

local function todo_status_label(st: string): string
	if st == "ASSIGNED" then
		return t("queue.todo_assigned")
	end
	local key = "queue.todo_status_" .. st
	if tern.i18n.has(key) then
		return t(key)
	end
	return st
end

local function format_ago(ms: number?): string
	if not ms or ms <= 0 then
		return "-"
	end
	local secs = math.floor(ms / 1000)
	local ok, txt = pcall(function()
		return tern.i18n.ago(secs, { form = "compact" })
	end)
	if ok and type(txt) == "string" and txt ~= "" then
		return txt
	end
	return tostring(secs)
end

local function get_untracked_cards(todo: TodoSnapshot?): { TodoCardItem }
	if not todo then
		return {}
	end
	if type(todo.untracked_cards) == "table" then
		return todo.untracked_cards
	end
	if type(todo.pending_cards) == "table" then
		return todo.pending_cards
	end
	return {}
end

local TODO_LANES = { "pending", "in_progress", "in_review", "blocked", "done", "history" }

-- Project once per snapshot. Keyboard navigation follows the same column order as the lists.
local function project_todo(todo: TodoSnapshot?): TodoBoard
	local lanes: { [string]: { TodoListEntry } } = {}
	for _, lane in TODO_LANES do
		lanes[lane] = {}
	end
	if todo then
		for _, task in (todo.tasks or {}) do
			local lane = if task.status == "ASSIGNED" then "in_progress" else string.lower(task.status)
			if not lanes[lane] then
				lane = "history"
			end
			table.insert(lanes[lane], {
				key = "task:" .. tostring(task.id), lane = lane, kind = "task", task = task,
			})
		end
		for _, card in get_untracked_cards(todo) do
			if card.column == "todo" then
				table.insert(lanes.pending, {
					key = "card:" .. tostring(card.line_no) .. ":" .. card.fingerprint,
					lane = "pending", kind = "card", card = card,
				})
			end
		end
		for _, card in (todo.manual_cards or {}) do
			table.insert(lanes[card.column], {
				key = "manual:" .. tostring(card.line_no) .. ":" .. card.fingerprint,
				lane = card.column, kind = "manual", card = card,
			})
		end
	end

	local entries: { TodoListEntry } = {}
	local counts: { [string]: number } = {}
	for _, lane in TODO_LANES do
		local items = lanes[lane]
		table.move(items, 1, #items, #entries + 1, entries)
		counts[lane] = #items
	end
	-- The CLI limits task details, not progress. Older snapshots only have the visible cards.
	local progress = if todo then todo.progress else nil
	if progress then
		for lane, count in progress do
			counts[lane] = count
		end
	end
	return {
		lanes = lanes, entries = entries, counts = counts,
		total = counts.pending + counts.in_progress + counts.in_review + counts.blocked + counts.done,
	}
end

local function filtered_requests(snap: QueueSnapshot?, tab: string): { MergeRequestItem }
	local out: { MergeRequestItem } = {}
	if not snap or not snap.requests then
		return out
	end
	for _, r in snap.requests do
		if tab == "all" or ACTIVE_SET[r.status] then
			table.insert(out, r)
		end
	end
	return out
end

local function find_request_by_id(snap: QueueSnapshot?, req_id: number?): MergeRequestItem?
	if not snap or not snap.requests or req_id == nil then
		return nil
	end
	for _, r in snap.requests do
		if r.id == req_id then
			return r
		end
	end
	return nil
end

local function find_todo_task_by_id(snap: QueueSnapshot?, task_id: number?): TodoTaskItem?
	if not snap or not snap.todo or not snap.todo.tasks or task_id == nil then
		return nil
	end
	for _, task in snap.todo.tasks do
		if task.id == task_id then
			return task
		end
	end
	return nil
end

local function sync_selection(state: QueueBlockState)
	local snap = state.snap
	if not snap then
		return
	end
	local list = filtered_requests(snap, if state.tab == "all" then "all" else "active")
	if #list == 0 then
		state.selected_id = nil
	else
		local found = false
		if state.selected_id ~= nil then
			for _, r in list do
				if r.id == state.selected_id then
					found = true
					break
				end
			end
		end
		if not found then
			state.selected_id = list[1].id
		end
	end

	local todo_entries = state.board.entries
	if #todo_entries == 0 then
		state.selected_todo_key = nil
	else
		local tfound = false
		if state.selected_todo_key ~= nil then
			for _, entry in todo_entries do
				if entry.key == state.selected_todo_key then
					tfound = true
					break
				end
			end
		end
		if not tfound then
			state.selected_todo_key = todo_entries[1].key
		end
	end

	local peers = snap.peers or {}
	if #peers == 0 then
		state.selected_peer_key = nil
	else
		local pfound = false
		if state.selected_peer_key ~= nil then
			for _, p in peers do
				if p.worktree_key == state.selected_peer_key then
					pfound = true
					break
				end
			end
		end
		if not pfound then
			state.selected_peer_key = peers[1].worktree_key
		end
	end
	if state.tab ~= "peers" or state.more_peer_key ~= state.selected_peer_key then
		state.more_peer_key = nil
	end
	local picker = state.member_picker
	if picker and (state.tab ~= "peers" or picker.key ~= state.selected_peer_key) then
		state.member_picker = nil
	end
end

local function find_selected_request(state: QueueBlockState): MergeRequestItem?
	return find_request_by_id(state.snap, state.selected_id)
end

local function find_peer(snap: QueueSnapshot, key: string?): PeerItem?
	for _, peer in (snap.peers or {}) do
		if peer.worktree_key == key then
			return peer
		end
	end
	return nil
end

-- Window ticks share this host. Never infer a live tier from the repository policy.
local fast_by_pane: { [number]: { session: string, enabled: boolean, expires: number } } = {}
local function observe_fast(agents: { any })
	local now = tern.now()
	for pane, entry in fast_by_pane do
		if entry.expires <= now then fast_by_pane[pane] = nil end
	end
	for _, a in agents do
		if a.omp and a.fast ~= nil then
			local entry = fast_by_pane[a.pane]
			if entry and entry.session == a.omp then
				entry.enabled, entry.expires = a.fast, now + 12000
			else
				fast_by_pane[a.pane] = { session = a.omp, enabled = a.fast, expires = now + 12000 }
			end
		else
			fast_by_pane[a.pane] = nil
		end
	end
end

local function peer_status(peer: PeerItem): (string, string?)
	if not peer.session_id then return t("queue.peer_unbound"), nil end
	local label = if peer.agent == "agy" then "agy · ACP" else "OMP"
	if not peer.online then return label .. " · " .. t("queue.peer_offline"), nil end
	local status = label .. " · " .. t("queue.peer_online", { pid = tostring(peer.pid or peer.omp_pid) })
	if peer.agent == "agy" then return status, nil end
	local entry = if peer.tern_pane then fast_by_pane[peer.tern_pane] else nil
	local fast = if not entry or entry.session ~= peer.session_id or entry.expires <= tern.now() then t("queue.peer_fast_unknown")
		elseif entry.enabled then t("queue.peer_fast_on") else t("queue.peer_fast_off")
	return status .. " · Fast " .. fast, fast
end

local agy = require("./agy")
agy.install()
local UUID = agy.UUID

local function current_worktree(snap: QueueSnapshot, peer: PeerItem): boolean
	if not snap.initialized or not snap.common_dir or peer.branch == "" or peer.branch == "(detached)" then
		return false
	end
	-- Historical peers can outlive a removed worktree. Never launch from their stored paths.
	for _, wt in (snap.worktrees or {}) do
		if wt.key == peer.worktree_key and wt.path == peer.worktree_path and wt.branch == peer.branch then
			return true
		end
	end
	return false
end

local function can_resume_peer(snap: QueueSnapshot, peer: PeerItem): boolean
	return peer.session_id ~= nil and string.match((string.gsub(peer.session_id, "^agy:", "")), UUID) ~= nil
		and peer.online == false and peer.omp_pid == nil and peer.agent_state == "offline" and current_worktree(snap, peer)
end

local function can_force_unbind_offline(snap: QueueSnapshot, peer: PeerItem): boolean
	return peer.session_id ~= nil and peer.online == false and current_worktree(snap, peer)
end

local function can_manage_member(snap: QueueSnapshot, peer: PeerItem): boolean
	return current_worktree(snap, peer) and (not peer.session_id or (peer.online and peer.tern_pane ~= nil))
end

local function picker_matches(picker: MemberPicker, snap: QueueSnapshot, peer: PeerItem): boolean
	return picker.common == snap.common_dir and picker.key == peer.worktree_key and picker.branch == peer.branch
		and picker.owner == peer.session_id and can_manage_member(snap, peer)
end

local function find_selected_todo(state: QueueBlockState): TodoListEntry?
	if state.selected_todo_key == nil then
		return nil
	end
	for _, entry in state.board.entries do
		if entry.key == state.selected_todo_key then
			return entry
		end
	end
	return nil
end

local function prune_dead_blocks()
	local live: { [number]: boolean } = {}
	for _, p in tern.pane.list() do
		live[p.pane] = true
	end
	for pid, _ in running_blocks do
		if not live[pid] then
			running_blocks[pid] = nil
		end
	end
	for pid, _ in running_diff_blocks do
		if not live[pid] then
			running_diff_blocks[pid] = nil
		end
	end
end

-- One Tern host worker serves all of its windows. Only the originating window
-- gets the action; prompts are never written to a PTY or passed as argv.
local worker: any = nil
local next_call = 0
local waiting: { [number]: (any) -> () } = {}
local resume_tabs: { [string]: any } = {}

local function bun_exe(): string
	local home = tern.getenv("USERPROFILE") or tern.getenv("HOME") or ""
	local bun = norm_slashes(home) .. "/.bun/bin/bun.exe"
	return if tern.fs.exists(bun) then bun else "bun"
end

local function team_call(data: any, done: (any) -> ())
	next_call += 1
	local id = next_call
	data.id = id
	waiting[id] = done
	local function complete(reply: any)
		local cb = waiting[reply.id]
		waiting[reply.id] = nil
		if cb then cb(reply) end
	end
	local ok, reason = pcall(function()
		if not worker then
			worker = tern.process.spawn({bun_exe(), "--no-env-file", "--no-install", norm_slashes(tern.plugin.dir) .. "/omp-extension/team.ts"}, {
				env = { OMP_MERGE_PYTHON = resolve_python_exe() },
				stdout = function(line: string)
					local decoded, reply = pcall(tern.json.decode, line)
					if decoded and type(reply) == "table" and type(reply.id) == "number" then complete(reply) end
				end,
				exit = function(result: any)
					worker = nil
					local calls = waiting
					waiting = {}
					for _, cb in calls do cb({ok = false, error = result.stderr}) end
				end,
			})
		end
		worker:write(tern.json.encode(data) .. "\n")
	end)
	if not ok then complete({ id = id, ok = false, error = tostring(reason) }) end
end

local function run_cli_stdin(
	cwd: string,
	cli_args: { string },
	stdin_text: string?,
	cb: (ok: boolean, data: any, err: string?) -> ()
)
	local py = resolve_python_exe()
	local argv: { string } = { py, "-B", "-E", cli_script_path(), "--cwd=" .. cwd, "--json" }
	for _, a in cli_args do
		table.insert(argv, a)
	end
	local run_cwd = if tern.fs.exists(cwd) then cwd else tern.plugin.dir
	local opts: { [string]: any } = { cwd = run_cwd, timeout_ms = 12000 }
	if stdin_text ~= nil then
		opts.stdin = stdin_text
	end
	local ok_spawn, spawn_err = pcall(function()
		tern.process.run(argv, opts, function(res: ProcessResult)
			local out = string.gsub(res.stdout or "", "^%s+", "")
			if out == "" then
				cb(false, nil, if res.stderr and res.stderr ~= "" then res.stderr else ("exit " .. tostring(res.status)))
				return
			end
			local ok_dec, decoded = pcall(tern.json.decode, out)
			if not ok_dec or type(decoded) ~= "table" then
				cb(false, nil, "JSON decode error: " .. string.sub(out, 1, 200))
				return
			end
			if res.status ~= 0 or decoded.ok == false then
				cb(false, decoded, tostring(decoded.error or res.stderr or ("exit " .. tostring(res.status))))
				return
			end
			cb(true, decoded, nil)
		end)
	end)
	if not ok_spawn then
		cb(false, nil, tostring(spawn_err))
	end
end

local function run_cli(cwd: string, cli_args: { string }, cb: (ok: boolean, data: any, err: string?) -> ())
	run_cli_stdin(cwd, cli_args, nil, cb)
end

local function run_write_cli_stdin(
	snap: QueueSnapshot?,
	cwd: string,
	args: { string },
	stdin_text: string?,
	cb: (boolean, any, string?) -> ()
)
	if not snap or not snap.common_dir or snap.common_dir == "" then
		cb(false, nil, t("queue.toast_no_main_worktree"))
		return
	end
	local full_args: { string } = { "--expected-common-dir=" .. snap.common_dir }
	for _, a in args do
		table.insert(full_args, a)
	end
	run_cli_stdin(cwd, full_args, stdin_text, cb)
end

local function run_write_cli(snap: QueueSnapshot?, cwd: string, args: { string }, cb: (boolean, any, string?) -> ())
	run_write_cli_stdin(snap, cwd, args, nil, cb)
end

local function is_non_git_response(data: any, err: string?): boolean
	if type(data) == "table" and data.is_git == false then
		return true
	end
	if type(err) == "string" and err ~= "" then
		local low = string.lower(err)
		if
			string.find(low, "not a git repository", 1, true)
			or string.find(low, "not in a git directory", 1, true)
			or string.find(low, "outside a git", 1, true)
		then
			return true
		end
	end
	return false
end

local function safe_render_block(state: QueueBlockState)
	if running_blocks[state.cx.pane] ~= state then
		return
	end
	pcall(function()
		state.cx:render()
	end)
end

local function safe_render_diff_block(state: DiffBlockState)
	if running_diff_blocks[state.cx.pane] ~= state then
		return
	end
	pcall(function()
		state.cx:render()
	end)
end

local ensure_poll_loop: () -> ()

local function broadcast_snapshot(cwd: string, snap: QueueSnapshot)
	local dkey = norm_key(cwd)
	snapshots_by_dir[dkey] = snap
	if snap.toplevel and snap.toplevel ~= "" then
		snapshots_by_dir[norm_key(snap.toplevel)] = snap
	end
	if snap.common_dir and snap.common_dir ~= "" then
		snapshots_by_dir[norm_key(snap.common_dir)] = snap
	end
	if snap.worktrees then
		for _, p in snap.worktrees do
			snapshots_by_dir[norm_key(p.path)] = snap
		end
	end

	local active_key = norm_key(active_widget_cwd)
	local matches_active = (active_widget_cwd == "" or active_key == dkey)
	if not matches_active and snap.toplevel and snap.toplevel ~= "" then
		matches_active = (norm_key(snap.toplevel) == active_key)
	end
	if not matches_active and snap.worktrees then
		for _, p in snap.worktrees do
			if norm_key(p.path) == active_key then
				matches_active = true
				break
			end
		end
	end
	if matches_active then
		if active_widget_cwd == "" then
			active_widget_cwd = cwd
		end
		active_snapshot = snap
	end

	prune_dead_blocks()
	for _, bstate in running_blocks do
		local bkey = norm_key(bstate.cwd)
		local match = (bkey == dkey)
		if not match and bstate.snap and bstate.snap.common_dir and snap.common_dir then
			match = (norm_key(bstate.snap.common_dir) == norm_key(snap.common_dir))
		end
		if not match and snap.worktrees then
			for _, p in snap.worktrees do
				if norm_key(p.path) == bkey then
					match = true
					break
				end
			end
		end
		if match then
			if bstate.automation and bstate.snap and (bstate.snap.common_dir ~= snap.common_dir or not snap.meta or not bstate.snap.meta
				or bstate.snap.meta.judge_model ~= snap.meta.judge_model) then
				bstate.judge_candidate = nil
			end
			if bstate.snap and bstate.snap.common_dir ~= snap.common_dir then
				bstate.auto_draft = nil
				bstate.auto_pending_confirm = nil
				bstate.auto_batch_preview = nil
				bstate.auto_sensitive_test = nil
				bstate.auto_export_json = nil
				bstate.auto_export_version = nil
			elseif bstate.auto_export_version ~= nil and snap.meta and snap.meta.config_version ~= bstate.auto_export_version then
				bstate.auto_export_json = nil
				bstate.auto_export_version = nil
			end
			bstate.snap = snap
			bstate.board = project_todo(snap.todo)
			bstate.loading = false
			bstate.error_msg = nil
			sync_selection(bstate)
			safe_render_block(bstate)
		end
	end

	pcall(tern.chrome.refresh)
	ensure_poll_loop()
end

local function get_dir_refresh_state(dkey: string, cwd: string): DirRefreshState
	local st = dir_refresh_states[dkey]
	if st == nil then
		st = {
			in_flight = false,
			pending = false,
			pending_cwd = cwd,
			debounce_timer = false,
			waiters = {},
			next_waiters = {},
		}
		dir_refresh_states[dkey] = st
	end
	return st
end

local refresh_dir: (cwd: string, on_done: ((snap: QueueSnapshot?, err: string?) -> ())?, debounce_ms: number?) -> ()

refresh_dir = function(cwd: string, on_done: ((snap: QueueSnapshot?, err: string?) -> ())?, debounce_ms: number?)
	if cwd == "" then
		if on_done then
			on_done(nil, "empty cwd")
		end
		return
	end
	local dkey = norm_key(cwd)
	local st = get_dir_refresh_state(dkey, cwd)

	if debounce_ms and debounce_ms > 0 then
		st.pending_cwd = cwd
		if on_done then
			table.insert(st.next_waiters, on_done)
		end
		if st.in_flight then
			st.pending = true
			return
		end
		if st.debounce_timer then
			return
		end
		st.debounce_timer = true
		tern.timer(debounce_ms, function()
			st.debounce_timer = false
			local queued_waiters = st.next_waiters
			st.next_waiters = {}
			refresh_dir(st.pending_cwd, function(snap, err)
				for _, fn in queued_waiters do
					pcall(fn, snap, err)
				end
			end, nil)
		end)
		return
	end

	if st.in_flight then
		st.pending = true
		st.pending_cwd = cwd
		if on_done then
			table.insert(st.next_waiters, on_done)
		end
		return
	end

	st.in_flight = true
	if on_done then
		table.insert(st.waiters, on_done)
	end

	run_cli(cwd, { "status", "--limit", "60", "--include-stats" }, function(ok, data, err)
		st.in_flight = false
		local snap: QueueSnapshot? = nil
		if ok and type(data) == "table" then
			snap = data :: QueueSnapshot
			broadcast_snapshot(cwd, snap)
		elseif is_non_git_response(data, err) then
			local non_git_snap: QueueSnapshot = {
				ok = false,
				is_git = false,
				initialized = false,
				error = err,
			}
			snapshots_by_dir[dkey] = non_git_snap
			if norm_key(active_widget_cwd) == dkey then
				active_snapshot = nil
				pcall(tern.chrome.refresh)
			end
		end

		local done_waiters = st.waiters
		st.waiters = {}
		for _, fn in done_waiters do
			pcall(fn, snap, if snap then nil else err)
		end

		if st.pending then
			st.pending = false
			local follow_cwd = st.pending_cwd
			local follow_waiters = st.next_waiters
			st.next_waiters = {}
			refresh_dir(follow_cwd, function(next_snap, next_err)
				for _, fn in follow_waiters do
					pcall(fn, next_snap, next_err)
				end
			end, nil)
		end
	end)
end

local function collect_poll_targets(): { string }
	local targets: { string } = {}
	local seen_keys: { [string]: boolean } = {}
	local seen_repos: { [string]: boolean } = {}

	local function try_add(cwd: string, snap_hint: QueueSnapshot?)
		if cwd == "" then
			return
		end
		local dkey = norm_key(cwd)
		if seen_keys[dkey] then
			return
		end
		local cached = snap_hint or snapshots_by_dir[dkey]
		if cached and cached.is_git == false then
			return
		end
		if cached and type(cached.common_dir) == "string" and cached.common_dir ~= "" then
			local rkey = norm_key(cached.common_dir)
			if seen_repos[rkey] then
				return
			end
			seen_repos[rkey] = true
		end
		seen_keys[dkey] = true
		table.insert(targets, cwd)
	end

	for _, bstate in running_blocks do
		try_add(bstate.cwd, bstate.snap)
	end
	if active_snapshot ~= nil and active_snapshot.is_git == true and active_snapshot.initialized == true and active_widget_cwd ~= "" then
		try_add(active_widget_cwd, active_snapshot)
	end
	return targets
end

ensure_poll_loop = function()
	if poll_timer_active then
		return
	end
	prune_dead_blocks()
	if #collect_poll_targets() == 0 then
		return
	end
	poll_timer_active = true
	tern.timer(3000, function()
		poll_timer_active = false
		prune_dead_blocks()
		local targets = collect_poll_targets()
		if #targets == 0 then
			return
		end
		if poll_in_flight then
			ensure_poll_loop()
			return
		end
		poll_in_flight = true
		local remaining = #targets
		for _, target_cwd in targets do
			refresh_dir(target_cwd, function()
				remaining -= 1
				if remaining <= 0 then
					poll_in_flight = false
					ensure_poll_loop()
				end
			end, nil)
		end
	end)
end

-- ==========================================================================
-- Statusbar Widget (`omp-merge/queue`)
-- ==========================================================================

local function build_widget_card(snap: QueueSnapshot): { WidgetCardRow }
	local meta = snap.meta
	local counts = snap.counts
	local rows: { WidgetCardRow } = {}
	if not meta or not counts then
		return rows
	end

	local pause_btn: WidgetCardButton = if meta.paused
		then { id = "resume", label = t("widget.card_btn_resume") }
		else { id = "pause", label = t("widget.card_btn_pause") }

	table.insert(rows, {
		id = "head_ctrl",
		label = snap.repo_name or t("widget.card_heading"),
		text = if meta.paused then t("widget.card_state_paused") else t("widget.card_state_running"),
		tone = if meta.paused then "warn" else "ok",
		actions = {
			pause_btn,
			{ id = "refresh", label = t("queue.btn_refresh") },
		},
	})

	table.insert(rows, {
		label = t("widget.card_target"),
		text = meta.target_branch,
		tone = "accent",
	})

	table.insert(rows, {
		label = t("widget.card_verify"),
		text = if meta.verify_cmd ~= "" then meta.verify_cmd else t("widget.card_verify_unset"),
		tone = if meta.verify_cmd ~= "" then "muted" else "warn",
	})

	local active_list = filtered_requests(snap, "active")
	if #active_list > 0 then
		table.insert(rows, {
			heading = true,
			text = t("widget.card_section_active"),
			label = tostring(#active_list),
		})
		local shown = 0
		for _, r in active_list do
			if shown >= 6 then
				break
			end
			shown += 1
			local row_tone: string = "muted"
			if r.status == "BLOCKED_HUMAN" then
				row_tone = "error"
			elseif r.status == "CHANGES_REQUESTED" then
				row_tone = "warn"
			elseif r.status == "REVIEWING" or r.status == "VERIFYING" or r.status == "MERGING" then
				row_tone = "accent"
			end
			local acts: { WidgetCardButton }? = nil
			if r.status == "BLOCKED_HUMAN" then
				acts = {
					{ id = "approve:" .. tostring(r.id) .. ":" .. r.head_sha, label = t("widget.card_btn_approve") },
					{ id = "reject:" .. tostring(r.id) .. ":" .. r.head_sha, label = t("widget.card_btn_reject") },
				}
			end
			local req_label = if r.todo_task_id
				then string.format("#%d [T%d] %s", r.id, r.todo_task_id, r.source_branch)
				else string.format("#%d %s", r.id, r.source_branch)
			table.insert(rows, {
				id = "req_" .. tostring(r.id),
				label = req_label,
				text = string.format("%s · R%d/%d · %s", status_label(r.status), r.round, r.max_rounds, r.short_sha),
				href = "tern-omp-merge:focus?cwd=" .. url_encode(r.source_worktree),
				tone = row_tone,
				actions = acts,
			})
		end
	end

	local peers = snap.peers or {}
	if #peers > 0 then
		table.insert(rows, {
			heading = true,
			text = t("widget.card_section_peers"),
			label = tostring(#peers),
		})
		local pshown = 0
		for _, p in peers do
			if pshown >= 5 then
				break
			end
			pshown += 1
			local st_txt = peer_status(p)
			table.insert(rows, {
				id = "peer_" .. tostring(pshown),
				label = p.branch,
				text = st_txt .. (if p.dirty then (" · " .. t("queue.peer_dirty")) else ""),
				href = "tern-omp-merge:focus?cwd=" .. url_encode(p.worktree_path),
				tone = if p.online then "ok" else "muted",
			})
		end
	end

	return rows
end

local function compute_status_chip(snap: QueueSnapshot?): (string, string, string)
	if not snap or not snap.is_git then
		return t("widget.name"), "branch", "muted"
	end
	if not snap.initialized or not snap.meta or not snap.counts then
		local wt_cnt = if snap.worktrees then #snap.worktrees else 1
		if wt_cnt > 1 then
			return t("widget.uninit_chip", { count = wt_cnt }), "branch", "info"
		end
		return t("widget.name"), "branch", "muted"
	end

	local meta = snap.meta
	local c = snap.counts
	local text = t("widget.idle", { peers = c.worktrees })
	local tone = "muted"
	local icon = "branch"

	if meta.paused then
		icon = "pause"
		tone = "warning"
		text = if c.active > 0
			then t("widget.paused", { active = c.active })
			else t("widget.paused_idle")
	elseif c.blocked > 0 then
		tone = "error"
		text = t("widget.blocked", { count = c.blocked })
	elseif c.running > 0 then
		tone = "accent"
		text = if c.queued > 0
			then t("widget.reviewing", { count = c.queued })
			else t("widget.verifying", { count = c.active })
	elseif c.queued > 0 then
		tone = "accent"
		text = t("widget.queued", { count = c.queued })
	elseif c.rework > 0 then
		tone = "warning"
		text = t("widget.rework", { count = c.rework })
	end
	return text, icon, tone
end

local function make_chip_payload(snap: QueueSnapshot?): { [string]: any }
	local text, icon, tone = compute_status_chip(snap)
	return {
		is_git = if snap then snap.is_git else false,
		text = text,
		icon = icon,
		tone = tone,
	}
end

local function build_uninit_widget_card(snap: QueueSnapshot): { WidgetCardRow }
	local wt_cnt = if snap.worktrees then #snap.worktrees else 1
	return {
		{
			id = "uninit_ctrl",
			label = snap.repo_name or t("widget.card_heading"),
			text = t("widget.card_uninit_desc", { count = wt_cnt }),
			tone = "muted",
			actions = {
				{ id = "init_default", label = t("widget.card_btn_init") },
				{ id = "init_gate", label = t("widget.card_btn_init_gate") },
			},
		},
	}
end

local function register_widget()
	tern.chrome.widget("queue", {
		name = t("widget.name"),
		description = t("widget.description"),
		icon = "branch",
		styles = { "text" },
		render = function(_pane: StatusPaneInfo?): WidgetView?
			local snap = active_snapshot
			if not snap or not snap.is_git then
				return nil
			end
			local text, icon, tone = compute_status_chip(snap)
			local card = if snap.initialized then build_widget_card(snap) else build_uninit_widget_card(snap)
			return {
				text = text,
				icon = icon,
				tone = tone,
				command = "plugin.omp-merge.toggle",
				card = card,
			}
		end,
	})
end

register_widget()

tern.on("widget_action", function(ev: WidgetActionEvent, cx: EffectCx)
	if ev.widget ~= "queue" or active_widget_cwd == "" then
		return
	end
	local widget_cwd = active_widget_cwd
	local act = ev.act
	if act == "init_default" then
		run_write_cli(active_snapshot, widget_cwd, { "init" }, function(ok, _, err)
			if ok then
				cx:toast("success", t("queue.toast_inited"))
				refresh_dir(widget_cwd, nil, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	elseif act == "init_gate" then
		run_write_cli(active_snapshot, widget_cwd, { "init", "--verify-cmd=cmake --build build --config Release" }, function(ok, _, err)
			if ok then
				cx:toast("success", t("queue.toast_inited"))
				refresh_dir(widget_cwd, nil, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	elseif act == "pause" then
		run_write_cli(active_snapshot, widget_cwd, { "pause" }, function(ok, _, err)
			if ok then
				cx:toast("info", t("queue.toast_paused"))
				refresh_dir(widget_cwd, nil, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	elseif act == "resume" then
		run_write_cli(active_snapshot, widget_cwd, { "resume" }, function(ok, _, err)
			if ok then
				cx:toast("success", t("queue.toast_resumed"))
				refresh_dir(widget_cwd, nil, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	elseif act == "refresh" then
		refresh_dir(widget_cwd, nil, nil)
	elseif string.sub(act, 1, 8) == "approve:" then
		-- Hover card keeps single-click normal approve (QUEUED) to prevent accidental direct merge.
		local id_str, head = string.match(act, "^approve:(%d+):(%x+)$")
		if not id_str or not head then return end
		local target_cwd = resolve_main_worktree_cwd_from_snap(active_snapshot) or widget_cwd
		run_write_cli(active_snapshot, target_cwd, { "approve", "--id", id_str, "--expected-head=" .. head }, function(ok, cli_data, err)
			if ok then
				cx:toast("success", t("queue.toast_approved", { id = id_str }))
				if type(cli_data) == "table" and type(cli_data.todo_sync_warning) == "string" and cli_data.todo_sync_warning ~= "" then
					cx:toast("warning", cli_data.todo_sync_warning)
				end
				refresh_dir(widget_cwd, nil, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	elseif string.sub(act, 1, 7) == "reject:" then
		local id_str, head = string.match(act, "^reject:(%d+):(%x+)$")
		if not id_str or not head then return end
		local target_cwd = resolve_main_worktree_cwd_from_snap(active_snapshot) or widget_cwd
		run_write_cli(active_snapshot, target_cwd, { "reject", "--id", id_str, "--expected-head=" .. head }, function(ok, cli_data, err)
			if ok then
				cx:toast("info", t("queue.toast_rejected", { id = id_str }))
				if type(cli_data) == "table" and type(cli_data.todo_sync_warning) == "string" and cli_data.todo_sync_warning ~= "" then
					cx:toast("warning", cli_data.todo_sync_warning)
				end
				refresh_dir(widget_cwd, nil, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	end
end)

-- ==========================================================================
-- Host Hooks & Window Messages
-- ==========================================================================

tern.on("locale", function(_ev: LocaleEvent)
	register_widget()
	pcall(tern.chrome.refresh)
	prune_dead_blocks()
	for _, bstate in running_blocks do
		safe_render_block(bstate)
	end
	for _, dstate in running_diff_blocks do
		safe_render_diff_block(dstate)
	end
end)

tern.on("cwd", function(ev: CwdEvent, _cx: EffectCx)
	if ev.path and ev.path ~= "" then
		active_widget_cwd = ev.path
		local cached = snapshots_by_dir[norm_key(ev.path)]
		active_snapshot = if cached and cached.is_git then cached else nil
		pcall(tern.chrome.refresh)
		refresh_dir(ev.path, nil, 150)
	end
end)

tern.on("command_finished", function(ev: CommandFinishedEvent, _cx: EffectCx)
	if active_widget_cwd == "" or type(ev.line) ~= "string" then
		return
	end
	local low = string.lower(ev.line)
	if
		string.find(low, "git ", 1, true)
		or string.find(low, "git.exe", 1, true)
		or string.find(low, "omp", 1, true)
		or string.find(low, "cmake ", 1, true)
		or string.find(low, "cmake.exe", 1, true)
	then
		refresh_dir(active_widget_cwd, nil, 350)
	end
end)

local function collect_dispatchable_peers(snap: QueueSnapshot?): ({ { [string]: any } }, string)
	local out: { { [string]: any } } = {}
	local reasons: { string } = {}
	if not snap then
		return out, ""
	end
	if type(snap.peers) == "table" then
		for _, p in snap.peers do
			if p.dispatchable == true then
				table.insert(out, {
					worktree_key = p.worktree_key,
					worktree_path = p.worktree_path,
					branch = p.branch,
					omp_pid = p.omp_pid,
					head_sha = p.head_sha,
					short_sha = p.short_sha,
				})
			elseif p.role ~= "main" and type(p.ineligible_reason) == "string" and p.ineligible_reason ~= "" then
				if #reasons < 4 then
					table.insert(reasons, p.branch .. ": " .. p.ineligible_reason)
				end
			end
		end
	end
	if #out == 0 and snap.todo and type(snap.todo.eligible_worktrees) == "table" then
		for _, ew in snap.todo.eligible_worktrees do
			table.insert(out, {
				worktree_key = ew.worktree_key,
				worktree_path = ew.worktree_path,
				branch = ew.branch,
				omp_pid = ew.omp_pid,
				head_sha = ew.head_sha,
				short_sha = ew.short_sha,
			})
		end
	end
	return out, table.concat(reasons, "; ")
end

-- ==========================================================================
-- Automation Settings & Config Center Helpers
-- ==========================================================================

local FALLBACK_DEFAULT_GLOBS: { string } = {
	"*security*",
	"*secrets*",
	"*auth*",
	"*safety*",
	"*interlock*",
}

local function trim_str(s: string): string
	return (string.match(s, "^%s*(.-)%s*$") or "")
end

local function normalize_glob_pattern(raw: string): string
	local s = trim_str(raw)
	s = string.gsub(s, "\\", "/")
	while string.sub(s, 1, 2) == "./" do
		s = string.sub(s, 3)
	end
	while string.sub(s, 1, 1) == "/" do
		s = string.sub(s, 2)
	end
	return s
end

local function is_valid_glob_pattern(pat: string): boolean
	if pat == "" or #pat > 256 then
		return false
	end
	if string.find(pat, "[%c]") ~= nil then
		return false
	end
	local depth = 0
	for i = 1, #pat do
		local ch = string.sub(pat, i, i)
		if ch == "[" then
			depth += 1
		elseif ch == "]" then
			depth -= 1
			if depth < 0 then
				return false
			end
		end
	end
	return depth == 0
end

local function is_overly_broad_glob(pat: string): boolean
	local p = string.lower(normalize_glob_pattern(pat))
	return p == "*" or p == "**" or p == "*.*" or p == "**/*" or p == "*/**" or p == "?"
end

local function default_globs_for_snap(snap: QueueSnapshot?): { string }
	if snap and type(snap.default_blocked_globs) == "table" and #snap.default_blocked_globs > 0 then
		return snap.default_blocked_globs
	end
	return FALLBACK_DEFAULT_GLOBS
end

local function is_default_glob(pat: string, defaults: { string }): boolean
	local low = string.lower(normalize_glob_pattern(pat))
	for _, d in defaults do
		if string.lower(normalize_glob_pattern(d)) == low then
			return true
		end
	end
	return false
end

local function extract_sensitive_rules(meta: QueueMeta, snap: QueueSnapshot?): { SensitiveRule }
	local defaults = default_globs_for_snap(snap)
	local out: { SensitiveRule } = {}
	local seen: { [string]: boolean } = {}
	if type(meta.sensitive_rules) == "table" and #meta.sensitive_rules > 0 then
		for _, r in meta.sensitive_rules do
			if type(r) == "table" and type(r.pattern) == "string" then
				local pat = normalize_glob_pattern(r.pattern)
				local key = string.lower(pat)
				if pat ~= "" and not seen[key] then
					seen[key] = true
					local src = tostring(r.source or "")
					if src ~= "default" and src ~= "custom" and src ~= "imported" then
						src = if is_default_glob(pat, defaults) then "default" else "custom"
					end
					table.insert(out, {
						pattern = pat,
						name = trim_str(tostring(r.name or "")),
						description = trim_str(tostring(r.description or "")),
						source = src,
					})
				end
			end
		end
		return out
	end
	for _, g in (meta.blocked_globs or {}) do
		local pat = normalize_glob_pattern(tostring(g))
		local key = string.lower(pat)
		if pat ~= "" and not seen[key] then
			seen[key] = true
			table.insert(out, {
				pattern = pat,
				name = "",
				description = "",
				source = if is_default_glob(pat, defaults) then "default" else "custom",
			})
		end
	end
	return out
end

local function clone_sensitive_rules(rules: { SensitiveRule }): { SensitiveRule }
	local out: { SensitiveRule } = {}
	for _, r in rules do
		table.insert(out, {
			pattern = r.pattern,
			name = r.name,
			description = r.description,
			source = r.source,
		})
	end
	return out
end

local function rules_to_globs(rules: { SensitiveRule }): { string }
	local out: { string } = {}
	for _, r in rules do
		table.insert(out, r.pattern)
	end
	return out
end

local function parse_rule_spec(raw: string): (string, string, string)
	local p1, rest1 = string.match(raw, "^([^|]+)|(.*)$")
	if not p1 then
		return normalize_glob_pattern(raw), "", ""
	end
	local p2, p3 = string.match(rest1 or "", "^([^|]*)|(.*)$")
	if not p2 then
		return normalize_glob_pattern(p1), trim_str(rest1 or ""), ""
	end
	return normalize_glob_pattern(p1), trim_str(p2), trim_str(p3 or "")
end

local function is_in_main_worktree(state: QueueBlockState, snap: QueueSnapshot?): boolean
	if not snap or not snap.meta then
		return false
	end
	local main_cwd = resolve_main_worktree_cwd_from_snap(snap)
	if not main_cwd then
		return false
	end
	local main_key = norm_key(main_cwd)
	local cwd_key = norm_key(state.cwd)
	if cwd_key == "." or cwd_key == "" then
		if snap.toplevel and snap.toplevel ~= "" then
			cwd_key = norm_key(snap.toplevel)
		else
			return false
		end
	end
	if type(snap.worktrees) == "table" and #snap.worktrees > 0 then
		local best_len = -1
		local best_key = ""
		for _, wt in snap.worktrees do
			if type(wt.path) == "string" and wt.path ~= "" then
				local wkey = norm_key(wt.path)
				if cwd_key == wkey or string.sub(cwd_key, 1, #wkey + 1) == (wkey .. "/") then
					if #wkey > best_len then
						best_len = #wkey
						best_key = wkey
					end
				end
			end
		end
		if best_len >= 0 then
			return best_key == main_key
		end
	end
	return cwd_key == main_key
end

local function meta_to_draft(meta: QueueMeta, snap: QueueSnapshot?): AutoDraft
	local pol = if meta.judge_policy == "tiered" then "tiered" else "strict"
	local rev_pct = if type(meta.judge_review_pct) == "number" then math.floor(meta.judge_review_pct) else 85
	local test_pct = if type(meta.judge_tests_pct) == "number" then math.floor(meta.judge_tests_pct) else 80
	local sens_pct = if type(meta.judge_sensitive_pct) == "number" then math.floor(meta.judge_sensitive_pct) else 85
	local mrounds = if type(meta.max_rounds) == "number" then math.floor(meta.max_rounds) else 3
	local cd = if type(meta.todo_cooldown_sec) == "number" then math.floor(meta.todo_cooldown_sec) else 20
	local cver = if type(meta.config_version) == "number" then math.floor(meta.config_version) else 1
	return {
		judge_policy = pol,
		judge_review_pct = math.clamp(rev_pct, 1, 100),
		judge_tests_pct = math.clamp(test_pct, 1, 100),
		judge_sensitive_pct = math.clamp(sens_pct, 1, 100),
		sensitive_rules = extract_sensitive_rules(meta, snap),
		target_branch = meta.target_branch or "main",
		verify_cmd = meta.verify_cmd or "",
		max_rounds = math.clamp(mrounds, 1, 20),
		merge_strategy = meta.merge_strategy or "ff-first",
		todo_auto_dispatch = meta.todo_auto_dispatch == true,
		todo_cooldown_sec = math.max(0, cd),
		member_agent = if meta.member_agent == "agy" then "agy" else "omp",
		member_fast = if meta.member_fast == "on" or meta.member_fast == "off" then meta.member_fast else "",
		round_policy = if meta.round_policy == "categorized" then "categorized" else "legacy",
		pre_review_enabled = meta.pre_review_enabled == true,
		pre_review_required = meta.pre_review_required == true,
		watchdog_enabled = meta.watchdog_enabled ~= false,
		resource_build_slots = if type(meta.resource_build_slots) == "number" then math.clamp(math.floor(meta.resource_build_slots), 0, 16) else 2,
		resource_regression_exclusive = meta.resource_regression_exclusive ~= false,
		base_version = cver,
	}
end

local function ensure_auto_draft(state: QueueBlockState, snap: QueueSnapshot, meta: QueueMeta): AutoDraft
	if state.auto_draft == nil then
		state.auto_draft = meta_to_draft(meta, snap)
	end
	return state.auto_draft :: AutoDraft
end

local function rules_equal(a: { SensitiveRule }, b: { SensitiveRule }): boolean
	if #a ~= #b then
		return false
	end
	for i = 1, #a do
		if a[i].pattern ~= b[i].pattern
			or a[i].name ~= b[i].name
			or a[i].description ~= b[i].description
			or a[i].source ~= b[i].source
		then
			return false
		end
	end
	return true
end

local function compute_draft_patch(meta: QueueMeta, draft: AutoDraft, snap: QueueSnapshot?): ({ [string]: any }, { string })
	local patch: { [string]: any } = {}
	local lines: { string } = {}
	local cur_pol = if meta.judge_policy == "tiered" then "tiered" else "strict"
	local cur_rev = if type(meta.judge_review_pct) == "number" then math.floor(meta.judge_review_pct) else 85
	local cur_test = if type(meta.judge_tests_pct) == "number" then math.floor(meta.judge_tests_pct) else 80
	local cur_sens = if type(meta.judge_sensitive_pct) == "number" then math.floor(meta.judge_sensitive_pct) else 85
	local cur_rules = extract_sensitive_rules(meta, snap)

	if draft.judge_policy ~= cur_pol then
		patch.judge_policy = draft.judge_policy
		table.insert(lines, t("queue.auto_diff_policy", { from = cur_pol, to = draft.judge_policy }))
	end
	if draft.judge_policy == "tiered" then
		if draft.judge_review_pct ~= cur_rev then
			patch.judge_review_pct = draft.judge_review_pct
			table.insert(lines, t("queue.auto_diff_thr", {
				name = t("queue.auto_thr_review"),
				from = tostring(cur_rev),
				to = tostring(draft.judge_review_pct),
			}))
		end
		if draft.judge_tests_pct ~= cur_test then
			patch.judge_tests_pct = draft.judge_tests_pct
			table.insert(lines, t("queue.auto_diff_thr", {
				name = t("queue.auto_thr_tests"),
				from = tostring(cur_test),
				to = tostring(draft.judge_tests_pct),
			}))
		end
		if draft.judge_sensitive_pct ~= cur_sens then
			patch.judge_sensitive_pct = draft.judge_sensitive_pct
			table.insert(lines, t("queue.auto_diff_thr", {
				name = t("queue.auto_thr_sensitive"),
				from = tostring(cur_sens),
				to = tostring(draft.judge_sensitive_pct),
			}))
		end
	end
	if not rules_equal(cur_rules, draft.sensitive_rules) then
		patch.sensitive_rules = clone_sensitive_rules(draft.sensitive_rules)
		patch.blocked_globs = rules_to_globs(draft.sensitive_rules)
		table.insert(lines, t("queue.auto_diff_globs", {
			from = tostring(#cur_rules),
			to = tostring(#draft.sensitive_rules),
		}))
	end
	if draft.target_branch ~= (meta.target_branch or "main") then
		patch.target_branch = draft.target_branch
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.auto_gate_target"),
			from = meta.target_branch or "main",
			to = draft.target_branch,
		}))
	end
	if draft.verify_cmd ~= (meta.verify_cmd or "") then
		patch.verify_cmd = draft.verify_cmd
		local from_cmd = if meta.verify_cmd ~= "" then meta.verify_cmd else "-"
		local to_cmd = if draft.verify_cmd ~= "" then draft.verify_cmd else "-"
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.auto_gate_verify"),
			from = from_cmd,
			to = to_cmd,
		}))
	end
	if draft.max_rounds ~= meta.max_rounds then
		patch.max_rounds = draft.max_rounds
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.auto_gate_rounds"),
			from = tostring(meta.max_rounds),
			to = tostring(draft.max_rounds),
		}))
	end
	if draft.merge_strategy ~= meta.merge_strategy then
		patch.merge_strategy = draft.merge_strategy
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.auto_gate_strategy"),
			from = meta.merge_strategy,
			to = draft.merge_strategy,
		}))
	end
	if draft.todo_auto_dispatch ~= meta.todo_auto_dispatch then
		patch.todo_auto_dispatch = draft.todo_auto_dispatch
		local from_auto = if meta.todo_auto_dispatch then t("queue.todo_auto_enabled") else t("queue.todo_auto_disabled")
		local to_auto = if draft.todo_auto_dispatch then t("queue.todo_auto_enabled") else t("queue.todo_auto_disabled")
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.dispatch"),
			from = from_auto,
			to = to_auto,
		}))
	end
	if draft.todo_cooldown_sec ~= meta.todo_cooldown_sec then
		patch.todo_cooldown_sec = draft.todo_cooldown_sec
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.dispatch"),
			from = tostring(meta.todo_cooldown_sec) .. "s",
			to = tostring(draft.todo_cooldown_sec) .. "s",
		}))
	end
	if draft.member_agent ~= meta.member_agent then
		patch.member_agent = draft.member_agent
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.member_default"),
			from = meta.member_agent,
			to = draft.member_agent,
		}))
	end
	local cur_fast = if meta.member_fast == "on" or meta.member_fast == "off" then meta.member_fast else ""
	if draft.member_fast ~= cur_fast and (draft.member_fast == "on" or draft.member_fast == "off") then
		patch.member_fast = draft.member_fast
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.member_fast"),
			from = if cur_fast ~= "" then cur_fast else "-",
			to = draft.member_fast,
		}))
	end
	local cur_rp = if meta.round_policy == "categorized" then "categorized" else "legacy"
	if draft.round_policy ~= cur_rp then
		patch.round_policy = draft.round_policy
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.auto_gate_round_policy"),
			from = cur_rp,
			to = draft.round_policy,
		}))
	end
	if draft.pre_review_enabled ~= (meta.pre_review_enabled == true) then
		patch.pre_review_enabled = draft.pre_review_enabled
		local from_pre = if meta.pre_review_enabled == true then "true" else "false"
		local to_pre = if draft.pre_review_enabled then "true" else "false"
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.auto_gate_pre_review"),
			from = from_pre,
			to = to_pre,
		}))
	end
	if draft.pre_review_required ~= (meta.pre_review_required == true) then
		patch.pre_review_required = draft.pre_review_required
		local from_req = if meta.pre_review_required == true then "true" else "false"
		local to_req = if draft.pre_review_required then "true" else "false"
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.auto_gate_pre_required"),
			from = from_req,
			to = to_req,
		}))
	end
	if draft.watchdog_enabled ~= (meta.watchdog_enabled ~= false) then
		patch.watchdog_enabled = draft.watchdog_enabled
		local from_wd = if meta.watchdog_enabled ~= false then "true" else "false"
		local to_wd = if draft.watchdog_enabled then "true" else "false"
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.auto_disp_watchdog"),
			from = from_wd,
			to = to_wd,
		}))
	end
	local cur_slots = if type(meta.resource_build_slots) == "number" then math.floor(meta.resource_build_slots) else 2
	if draft.resource_build_slots ~= cur_slots then
		patch.resource_build_slots = draft.resource_build_slots
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.auto_disp_build_slots"),
			from = tostring(cur_slots),
			to = tostring(draft.resource_build_slots),
		}))
	end
	if draft.resource_regression_exclusive ~= (meta.resource_regression_exclusive ~= false) then
		patch.resource_regression_exclusive = draft.resource_regression_exclusive
		local from_rx = if meta.resource_regression_exclusive ~= false then "true" else "false"
		local to_rx = if draft.resource_regression_exclusive then "true" else "false"
		table.insert(lines, t("queue.auto_diff_field", {
			name = t("queue.auto_disp_reg_excl"),
			from = from_rx,
			to = to_rx,
		}))
	end
	return patch, lines
end

local function split_multi_values(raw: string): { string }
	local out: { string } = {}
	local normalized = string.gsub(raw, "\r\n", "\n")
	normalized = string.gsub(normalized, "\r", "\n")
	for line in string.gmatch(normalized, "[^\n]+") do
		if string.find(line, "|", 1, true) ~= nil then
			local tr = trim_str(line)
			if tr ~= "" then
				table.insert(out, tr)
			end
		else
			for tok in string.gmatch(line, "[^,;]+") do
				local tr = trim_str(tok)
				if tr ~= "" then
					table.insert(out, tr)
				end
			end
		end
	end
	return out
end

local function build_batch_preview(existing: { SensitiveRule }, raw: string): AutoBatchPreview
	local existing_by_key: { [string]: SensitiveRule } = {}
	for _, r in existing do
		existing_by_key[string.lower(r.pattern)] = r
	end
	local parsed_items: { SensitiveRule } = {}
	local invalid = 0
	local trimmed = trim_str(raw)
	if string.sub(trimmed, 1, 1) == "[" then
		local ok_j, dec = pcall(tern.json.decode, trimmed)
		if ok_j and type(dec) == "table" then
			for _, elem in dec do
				if type(elem) == "string" then
					local pat, name, desc = parse_rule_spec(elem)
					if is_valid_glob_pattern(pat) then
						table.insert(parsed_items, { pattern = pat, name = name, description = desc, source = "imported" })
					else
						invalid += 1
					end
				elseif type(elem) == "table" and type(elem.pattern) == "string" then
					local pat = normalize_glob_pattern(elem.pattern)
					if is_valid_glob_pattern(pat) then
						table.insert(parsed_items, {
							pattern = pat,
							name = trim_str(tostring(elem.name or "")),
							description = trim_str(tostring(elem.description or "")),
							source = "imported",
						})
					else
						invalid += 1
					end
				else
					invalid += 1
				end
			end
		else
			invalid += 1
		end
	else
		for _, tok in split_multi_values(trimmed) do
			local pat, name, desc = parse_rule_spec(tok)
			if is_valid_glob_pattern(pat) then
				table.insert(parsed_items, { pattern = pat, name = name, description = desc, source = "imported" })
			else
				invalid += 1
			end
		end
	end

	local added = 0
	local duplicate = 0
	local modified = 0
	local conflicts: { string } = {}
	local seen_batch: { [string]: boolean } = {}
	local incoming: { SensitiveRule } = {}
	for _, item in parsed_items do
		local key = string.lower(item.pattern)
		if seen_batch[key] then
			duplicate += 1
		else
			seen_batch[key] = true
			local prev = existing_by_key[key]
			if prev == nil then
				added += 1
				table.insert(incoming, item)
			else
				local name_conflict = item.name ~= "" and prev.name ~= "" and item.name ~= prev.name
				local desc_conflict = item.description ~= "" and prev.description ~= "" and item.description ~= prev.description
				local fills_empty = (item.name ~= "" and prev.name == "") or (item.description ~= "" and prev.description == "")
				if name_conflict or desc_conflict or fills_empty then
					modified += 1
					table.insert(incoming, item)
					if name_conflict or desc_conflict then
						table.insert(conflicts, item.pattern)
					end
				else
					duplicate += 1
				end
			end
		end
	end
	return {
		added = added,
		duplicate = duplicate,
		modified = modified,
		removed = 0,
		invalid = invalid,
		incoming = incoming,
		conflicts = conflicts,
		conflict_resolution = "keep",
	}
end

local function apply_batch_preview(draft: AutoDraft, preview: AutoBatchPreview): (number, number)
	local idx_by_key: { [string]: number } = {}
	for i, r in draft.sensitive_rules do
		idx_by_key[string.lower(r.pattern)] = i
	end
	local added = 0
	for _, item in preview.incoming do
		local key = string.lower(item.pattern)
		local pos = idx_by_key[key]
		if pos == nil then
			table.insert(draft.sensitive_rules, {
				pattern = item.pattern,
				name = item.name,
				description = item.description,
				source = "imported",
			})
			idx_by_key[key] = #draft.sensitive_rules
			added += 1
		else
			local cur = draft.sensitive_rules[pos]
			if preview.conflict_resolution == "incoming" then
				if item.name ~= "" then
					cur.name = item.name
				end
				if item.description ~= "" then
					cur.description = item.description
				end
			else
				if cur.name == "" and item.name ~= "" then
					cur.name = item.name
				end
				if cur.description == "" and item.description ~= "" then
					cur.description = item.description
				end
			end
		end
	end
	return added, #draft.sensitive_rules
end

local function pretty_json(val: any, depth: number?): string
	local d = depth or 0
	local tv = type(val)
	if tv ~= "table" then
		return tern.json.encode(val)
	end
	local is_arr = true
	local count = 0
	for k, _ in val do
		count += 1
		if type(k) ~= "number" or k < 1 or k ~= math.floor(k) then
			is_arr = false
			break
		end
	end
	if count == 0 then
		return if is_arr then "[]" else "{}"
	end
	if is_arr and count ~= #val then
		is_arr = false
	end
	local pad = string.rep("  ", d + 1)
	local close_pad = string.rep("  ", d)
	local parts: { string } = {}
	if is_arr then
		for i = 1, #val do
			table.insert(parts, pad .. pretty_json(val[i], d + 1))
		end
		return "[\n" .. table.concat(parts, ",\n") .. "\n" .. close_pad .. "]"
	end
	local keys: { string } = {}
	for k, _ in val do
		table.insert(keys, tostring(k))
	end
	table.sort(keys)
	for _, k in keys do
		table.insert(parts, pad .. tern.json.encode(k) .. ": " .. pretty_json(val[k], d + 1))
	end
	return "{\n" .. table.concat(parts, ",\n") .. "\n" .. close_pad .. "}"
end

local function extract_string_list(v: any): { string }
	local out: { string } = {}
	if type(v) ~= "table" then
		return out
	end
	for _, item in v do
		if type(item) == "string" and item ~= "" then
			table.insert(out, item)
		elseif type(item) == "table" then
			local txt = tostring(item.message or item.reason or item.pattern or item.field or "")
			if txt ~= "" then
				table.insert(out, txt)
			end
		end
	end
	return out
end

local function extract_diff_lines(data: any, fallback: { string }): { string }
	if type(data) == "table" and type(data.diff) == "table" then
		local out: { string } = {}
		local is_arr = (#data.diff > 0)
		if is_arr then
			for _, item in data.diff do
				if type(item) == "string" then
					table.insert(out, item)
				elseif type(item) == "table" and item.field ~= nil then
					table.insert(out, tostring(item.field) .. ": " .. tern.json.encode(item.before) .. " -> " .. tern.json.encode(item.after))
				end
			end
		else
			local keys: { string } = {}
			for k, _ in data.diff do
				table.insert(keys, tostring(k))
			end
			table.sort(keys)
			for _, k in keys do
				local entry = data.diff[k]
				if type(entry) == "table" and (entry.before ~= nil or entry.after ~= nil) then
					table.insert(out, k .. ": " .. tern.json.encode(entry.before) .. " -> " .. tern.json.encode(entry.after))
				else
					table.insert(out, k .. ": " .. tern.json.encode(entry))
				end
			end
		end
		if #out > 0 then
			return out
		end
	end
	return fallback
end

local function find_auto_block_state(pane: number?, common_dir: string?): QueueBlockState?
	if pane ~= nil and running_blocks[pane] ~= nil then
		return running_blocks[pane]
	end
	for _, bstate in running_blocks do
		if bstate.automation and bstate.snap and (not common_dir or bstate.snap.common_dir == common_dir) then
			return bstate
		end
	end
	return nil
end

local function fetch_config_export(state: QueueBlockState)
	if state.auto_export_loading or not state.snap or not state.snap.initialized then
		return
	end
	state.auto_export_loading = true
	safe_render_block(state)
	run_cli(state.cwd, { "config-export" }, function(ok, data, err)
		state.auto_export_loading = false
		if running_blocks[state.cx.pane] ~= state then
			return
		end
		if not ok or type(data) ~= "table" then
			state.cx:toast("error", t("queue.toast_op_failed"), err or "config-export failed")
			safe_render_block(state)
			return
		end
		local payload: any = data
		if type(data.export) == "table" then
			payload = data.export
		elseif type(data.portable) == "table" then
			payload = data.portable
		elseif data.schema ~= nil and data.ok == true then
			local cleaned: { [string]: any } = {}
			for k, v in data do
				if k ~= "ok" then
					cleaned[k] = v
				end
			end
			payload = cleaned
		end
		state.auto_export_json = pretty_json(payload, 0)
		state.auto_export_version = if state.snap and state.snap.meta then state.snap.meta.config_version else nil
		safe_render_block(state)
	end)
end

local function run_sensitive_match_test(state: QueueBlockState, paths: { string }, query_label: string)
	local snap = state.snap
	if not snap or not snap.meta or #paths == 0 then
		return
	end
	local draft = ensure_auto_draft(state, snap, snap.meta)
	local use_draft = (state.auto_test_use_draft ~= false)
	local args: { string } = { "match-sensitive", "--paths-json=" .. tern.json.encode(paths) }
	if use_draft then
		table.insert(args, "--rules-json=" .. tern.json.encode(draft.sensitive_rules))
	end
	local thr_pct = if use_draft
		then (if draft.judge_policy == "strict" then 95 else draft.judge_sensitive_pct)
		else (if snap.meta.effective_judge_thresholds then snap.meta.effective_judge_thresholds.sensitive_pct else 95)

	state.busy_op = true
	safe_render_block(state)
	run_cli(state.cwd, args, function(ok, data, err)
		state.busy_op = false
		if running_blocks[state.cx.pane] ~= state then
			return
		end
		if not ok or type(data) ~= "table" then
			state.cx:toast("error", t("queue.toast_op_failed"), err or "match-sensitive failed")
			safe_render_block(state)
			return
		end
		local matches: { SensitiveMatchItem } = if type(data.matches) == "table" then data.matches else {}
		local hits: { string } = if type(data.hits) == "table" then data.hits else {}
		-- Annotate draft rule names/descriptions when testing unsaved draft rules
		if use_draft then
			local by_pat: { [string]: SensitiveRule } = {}
			for _, r in draft.sensitive_rules do
				by_pat[string.lower(r.pattern)] = r
			end
			for _, m in matches do
				if type(m.rule_details) ~= "table" or #m.rule_details == 0 then
					local details: { SensitiveRule } = {}
					for _, rp in (m.rules or {}) do
						local found = by_pat[string.lower(rp)]
						if found then
							table.insert(details, found)
						end
					end
					if #details > 0 then
						m.rule_details = details
					end
				end
			end
		end
		state.auto_sensitive_test = {
			query = query_label,
			mode = if use_draft then "draft" else "saved",
			hits = hits,
			matches = matches,
			threshold_pct = thr_pct,
		}
		safe_render_block(state)
	end)
end

local function run_import_dry_run(state: QueueBlockState, mode: string, json_text: string)
	local snap = state.snap
	if not snap or not snap.meta then
		return
	end
	if not is_in_main_worktree(state, snap) then
		state.cx:toast("error", t("queue.auto_readonly_short"))
		return
	end
	local main_cwd = resolve_main_worktree_cwd(state)
	if not main_cwd then
		state.cx:toast("error", t("queue.toast_no_main_worktree"))
		return
	end
	local ver = if type(snap.meta.config_version) == "number" then math.floor(snap.meta.config_version) else 1
	local args: { string } = {
		"config-import",
		"--mode=" .. mode,
		"--expected-config-version=" .. tostring(ver),
		"--dry-run",
		"--json=-",
	}
	state.busy_op = true
	safe_render_block(state)
	run_write_cli_stdin(snap, main_cwd, args, json_text, function(ok, data, err)
		state.busy_op = false
		if running_blocks[state.cx.pane] ~= state then
			return
		end
		if not ok or type(data) ~= "table" then
			state.cx:toast("error", t("queue.toast_op_failed"), err or "config-import dry-run failed")
			safe_render_block(state)
			return
		end
		local pending_vcmd = if type(data.verify_cmd_pending) == "string" and data.verify_cmd_pending ~= ""
			then data.verify_cmd_pending
			else nil
		local suggested = if type(data.suggested_judge_model) == "string" and data.suggested_judge_model ~= ""
			then data.suggested_judge_model
			else nil
		local diags = extract_string_list(data.diagnostics)
		for _, w in extract_string_list(data.warnings) do
			table.insert(diags, w)
		end
		state.auto_pending_confirm = {
			kind = "import",
			import_json = json_text,
			import_mode = mode,
			accept_verify_cmd = false,
			verify_cmd_pending = pending_vcmd,
			suggested_judge_model = suggested,
			conflicts = extract_string_list(data.conflicts),
			conflict_resolution = "keep",
			diff_lines = extract_diff_lines(data, {}),
			weakening_reasons = extract_string_list(data.weakening_reasons),
			diagnostics = diags,
			expected_version = ver,
		}
		safe_render_block(state)
	end)
end

local function commit_draft_patch(state: QueueBlockState, patch_json: string, expected_ver: number, confirm_weakening: boolean)
	local snap = state.snap
	if not snap or not snap.meta then
		return
	end
	local main_cwd = resolve_main_worktree_cwd(state)
	if not main_cwd then
		state.cx:toast("error", t("queue.toast_no_main_worktree"))
		return
	end
	local args: { string } = {
		"config",
		"--patch-json=-",
		"--expected-config-version=" .. tostring(expected_ver),
		"--actor-type=operator_ui",
	}
	if confirm_weakening then
		table.insert(args, "--confirm-weakening")
	end
	state.busy_op = true
	safe_render_block(state)
	run_write_cli_stdin(snap, main_cwd, args, patch_json, function(ok, data, err)
		state.busy_op = false
		if running_blocks[state.cx.pane] ~= state then
			return
		end
		if not ok then
			-- Preserve user draft on failure!
			state.cx:toast("error", t("queue.toast_op_failed"), err or "config save failed")
			refresh_dir(state.cwd, function()
				safe_render_block(state)
			end, nil)
			return
		end
		local new_ver = if type(data) == "table" and type(data.meta) == "table" and type(data.meta.config_version) == "number"
			then tostring(math.floor(data.meta.config_version))
			elseif type(data) == "table" and type(data.config_version) == "number" then tostring(math.floor(data.config_version))
			else tostring(expected_ver + 1)
		state.auto_draft = nil
		state.auto_show_diff = false
		state.auto_pending_confirm = nil
		state.auto_batch_preview = nil
		state.auto_export_json = nil
		state.auto_export_version = nil
		state.cx:toast("success", t("queue.auto_config_saved", { version = new_ver }))
		refresh_dir(state.cwd, function()
			safe_render_block(state)
		end, nil)
	end)
end

local function run_save_draft_dry_run(state: QueueBlockState)
	local snap = state.snap
	if not snap or not snap.meta then
		return
	end
	if not is_in_main_worktree(state, snap) then
		state.cx:toast("error", t("queue.auto_readonly_short"))
		return
	end
	local draft = ensure_auto_draft(state, snap, snap.meta)
	local patch, local_lines = compute_draft_patch(snap.meta, draft, snap)
	if #local_lines == 0 then
		return
	end
	local main_cwd = resolve_main_worktree_cwd(state)
	if not main_cwd then
		state.cx:toast("error", t("queue.toast_no_main_worktree"))
		return
	end
	local patch_json = tern.json.encode(patch)
	local expected_ver = draft.base_version
	local args: { string } = {
		"config",
		"--patch-json=-",
		"--expected-config-version=" .. tostring(expected_ver),
		"--dry-run",
	}
	state.busy_op = true
	safe_render_block(state)
	run_write_cli_stdin(snap, main_cwd, args, patch_json, function(ok, data, err)
		state.busy_op = false
		if running_blocks[state.cx.pane] ~= state then
			return
		end
		if not ok or type(data) ~= "table" then
			-- Preserve user draft on failure!
			state.cx:toast("error", t("queue.toast_op_failed"), err or "config dry-run failed")
			safe_render_block(state)
			return
		end
		local weakening = extract_string_list(data.weakening_reasons)
		local diags = extract_string_list(data.diagnostics)
		for _, w in extract_string_list(data.warnings) do
			table.insert(diags, w)
		end
		if #weakening > 0 or data.weakening == true or data.is_weakening == true then
			state.auto_pending_confirm = {
				kind = "save",
				patch_json = patch_json,
				conflicts = extract_string_list(data.conflicts),
				diff_lines = extract_diff_lines(data, local_lines),
				weakening_reasons = weakening,
				diagnostics = diags,
				expected_version = expected_ver,
			}
			safe_render_block(state)
			return
		end
		commit_draft_patch(state, patch_json, expected_ver, false)
	end)
end

local function run_reset_defaults_dry_run(state: QueueBlockState)
	local snap = state.snap
	if not snap or not snap.meta then
		return
	end
	if not is_in_main_worktree(state, snap) then
		state.cx:toast("error", t("queue.auto_readonly_short"))
		return
	end
	local main_cwd = resolve_main_worktree_cwd(state)
	if not main_cwd then
		state.cx:toast("error", t("queue.toast_no_main_worktree"))
		return
	end
	local ver = if type(snap.meta.config_version) == "number" then math.floor(snap.meta.config_version) else 1
	local args: { string } = {
		"config",
		"--reset-defaults",
		"--expected-config-version=" .. tostring(ver),
		"--dry-run",
	}
	state.busy_op = true
	safe_render_block(state)
	run_write_cli(snap, main_cwd, args, function(ok, data, err)
		state.busy_op = false
		if running_blocks[state.cx.pane] ~= state then
			return
		end
		if not ok or type(data) ~= "table" then
			state.cx:toast("error", t("queue.toast_op_failed"), err or "reset dry-run failed")
			safe_render_block(state)
			return
		end
		state.auto_pending_confirm = {
			kind = "reset",
			diff_lines = extract_diff_lines(data, { t("queue.auto_btn_reset_defaults") }),
			weakening_reasons = extract_string_list(data.weakening_reasons),
			diagnostics = extract_string_list(data.diagnostics),
			expected_version = ver,
		}
		safe_render_block(state)
	end)
end

local function execute_pending_confirm(state: QueueBlockState)
	local pending = state.auto_pending_confirm
	local snap = state.snap
	if not pending or not snap or not snap.meta then
		return
	end
	if not is_in_main_worktree(state, snap) then
		state.cx:toast("error", t("queue.auto_readonly_short"))
		return
	end
	if pending.kind == "save" and pending.patch_json then
		commit_draft_patch(state, pending.patch_json, pending.expected_version, true)
		return
	end
	local main_cwd = resolve_main_worktree_cwd(state)
	if not main_cwd then
		state.cx:toast("error", t("queue.toast_no_main_worktree"))
		return
	end
	if pending.kind == "reset" then
		local args: { string } = {
			"config",
			"--reset-defaults",
			"--expected-config-version=" .. tostring(pending.expected_version),
			"--actor-type=operator_ui",
			"--confirm-weakening",
		}
		state.busy_op = true
		safe_render_block(state)
		run_write_cli(snap, main_cwd, args, function(ok, _, err)
			state.busy_op = false
			if running_blocks[state.cx.pane] ~= state then
				return
			end
			if not ok then
				state.cx:toast("error", t("queue.toast_op_failed"), err or "reset failed")
				safe_render_block(state)
				return
			end
			state.auto_draft = nil
			state.auto_show_diff = false
			state.auto_pending_confirm = nil
			state.auto_batch_preview = nil
			state.auto_export_json = nil
			state.auto_export_version = nil
			state.cx:toast("success", t("queue.auto_config_reset_done"))
			refresh_dir(state.cwd, function()
				safe_render_block(state)
			end, nil)
		end)
	elseif pending.kind == "import" and pending.import_json then
		local args: { string } = {
			"config-import",
			"--mode=" .. (pending.import_mode or "merge"),
			"--expected-config-version=" .. tostring(pending.expected_version),
			"--actor-type=operator_ui",
			"--confirm-weakening",
			"--json=-",
		}
		if pending.accept_verify_cmd == true then
			table.insert(args, "--accept-verify-cmd")
		end
		if pending.conflict_resolution == "incoming" then
			table.insert(args, "--conflict-resolution=incoming")
		end
		state.busy_op = true
		safe_render_block(state)
		run_write_cli_stdin(snap, main_cwd, args, pending.import_json, function(ok, _, err)
			state.busy_op = false
			if running_blocks[state.cx.pane] ~= state then
				return
			end
			if not ok then
				state.cx:toast("error", t("queue.toast_op_failed"), err or "config-import failed")
				safe_render_block(state)
				return
			end
			state.auto_draft = nil
			state.auto_show_diff = false
			state.auto_pending_confirm = nil
			state.auto_batch_preview = nil
			state.auto_export_json = nil
			state.auto_export_version = nil
			state.cx:toast("success", t("queue.auto_config_imported"))
			refresh_dir(state.cwd, function()
				safe_render_block(state)
			end, nil)
		end)
	end
end

local function handle_prompt_result(ev: HostMessage, cx: EffectCx, data: { [string]: any })
	local op = tostring(data.op or "")
	local cwd = if type(data.cwd) == "string" and data.cwd ~= "" then data.cwd else active_widget_cwd
	if op == "" or cwd == "" then
		pcall(function()
			ev:reply({ ok = false, error = "missing op or cwd" })
		end)
		return
	end

	local function run_with_snap(snap: QueueSnapshot?)
		local target_cwd = cwd
		if not snap or not snap.common_dir or data.common_dir ~= snap.common_dir then
			ev:reply({ ok = false, error = t("queue.toast_no_main_worktree") })
			return
		end

		-- Draft-scoped & read-only Automation Settings prompt ops
		if string.sub(op, 1, 5) == "auto_" then
			local bstate = find_auto_block_state(tonumber(data.pane), snap.common_dir)
			if not bstate or not snap.meta then
				pcall(function()
					ev:reply({ ok = false, error = "automation panel not active" })
				end)
				return
			end
			if op == "auto_sens_search" then
				bstate.auto_sens_search = trim_str(tostring(data.query or ""))
				safe_render_block(bstate)
				pcall(function() ev:reply({ ok = true }) end)
				return
			elseif op == "auto_sensitive_test" then
				local raw_paths = trim_str(tostring(data.paths or ""))
				local list = split_multi_values(raw_paths)
				if #list == 0 then
					pcall(function() ev:reply({ ok = false, error = t("window.toast_empty_input") }) end)
					return
				end
				run_sensitive_match_test(bstate, list, raw_paths)
				pcall(function() ev:reply({ ok = true }) end)
				return
			end
			if not is_in_main_worktree(bstate, snap) then
				local msg = t("queue.auto_readonly_short")
				cx:toast("error", msg)
				pcall(function() ev:reply({ ok = false, error = msg, toasted = true }) end)
				return
			end
			local draft = ensure_auto_draft(bstate, snap, snap.meta)
			if op == "auto_threshold" then
				local dim = tostring(data.dim or "")
				local raw_v = trim_str(tostring(data.value or ""))
				local n = if string.match(raw_v, "^%d+$") then tonumber(raw_v) else nil
				if not n or n < 1 or n > 100 then
					pcall(function() ev:reply({ ok = false, error = t("queue.auto_thr_invalid") }) end)
					return
				end
				if dim == "review" then
					draft.judge_review_pct = n
				elseif dim == "tests" then
					draft.judge_tests_pct = n
				elseif dim == "sensitive" then
					draft.judge_sensitive_pct = n
				end
				bstate.auto_pending_confirm = nil
			elseif op == "auto_glob_add" then
				local pat, name, desc = parse_rule_spec(tostring(data.glob or ""))
				if not is_valid_glob_pattern(pat) then
					pcall(function() ev:reply({ ok = false, error = t("queue.auto_sens_invalid_err", { pattern = tostring(data.glob or "") }) }) end)
					return
				end
				local key = string.lower(pat)
				for _, r in draft.sensitive_rules do
					if string.lower(r.pattern) == key then
						pcall(function() ev:reply({ ok = false, error = t("queue.auto_sens_dup_err", { pattern = pat }) }) end)
						return
					end
				end
				table.insert(draft.sensitive_rules, {
					pattern = pat,
					name = name,
					description = desc,
					source = "custom",
				})
				if is_overly_broad_glob(pat) then
					cx:toast("warning", t("queue.auto_sens_broad_warn", { pattern = pat }))
				end
				bstate.auto_pending_confirm = nil
			elseif op == "auto_glob_edit" then
				local idx = tonumber(data.index)
				if not idx or idx < 1 or idx > #draft.sensitive_rules then
					pcall(function() ev:reply({ ok = false, error = "invalid rule index" }) end)
					return
				end
				local pat, name, desc = parse_rule_spec(tostring(data.glob or ""))
				if not is_valid_glob_pattern(pat) then
					pcall(function() ev:reply({ ok = false, error = t("queue.auto_sens_invalid_err", { pattern = tostring(data.glob or "") }) }) end)
					return
				end
				local key = string.lower(pat)
				for i, r in draft.sensitive_rules do
					if i ~= idx and string.lower(r.pattern) == key then
						pcall(function() ev:reply({ ok = false, error = t("queue.auto_sens_dup_err", { pattern = pat }) }) end)
						return
					end
				end
				local cur = draft.sensitive_rules[idx]
				cur.pattern = pat
				cur.name = name
				cur.description = desc
				if is_overly_broad_glob(pat) then
					cx:toast("warning", t("queue.auto_sens_broad_warn", { pattern = pat }))
				end
				bstate.auto_pending_confirm = nil
			elseif op == "auto_glob_batch" then
				local raw_txt = tostring(data.raw or "")
				bstate.auto_batch_preview = build_batch_preview(draft.sensitive_rules, raw_txt)
				bstate.auto_pending_confirm = nil
			elseif op == "auto_verify_cmd" then
				draft.verify_cmd = trim_str(tostring(data.verify_cmd or ""))
				bstate.auto_pending_confirm = nil
			elseif op == "auto_target_branch" then
				local br = trim_str(tostring(data.target_branch or ""))
				if br == "" then
					pcall(function() ev:reply({ ok = false, error = t("window.toast_empty_input") }) end)
					return
				end
				draft.target_branch = br
				bstate.auto_pending_confirm = nil
			elseif op == "auto_max_rounds" then
				local raw_r = trim_str(tostring(data.max_rounds or ""))
				local n = if string.match(raw_r, "^%d+$") then tonumber(raw_r) else nil
				if not n or n < 1 or n > 20 then
					pcall(function() ev:reply({ ok = false, error = t("queue.auto_gate_rounds_invalid") }) end)
					return
				end
				draft.max_rounds = n
				bstate.auto_pending_confirm = nil
			elseif op == "auto_cooldown" then
				local raw_cd = trim_str(tostring(data.cooldown or ""))
				if not string.match(raw_cd, "^%d+$") or #raw_cd > 9 then
					pcall(function() ev:reply({ ok = false, error = t("queue.invalid_cooldown") }) end)
					return
				end
				draft.todo_cooldown_sec = tonumber(raw_cd) or 0
				bstate.auto_pending_confirm = nil
			elseif op == "auto_import_json" then
				local mode = if data.mode == "overwrite" then "overwrite" else "merge"
				local jtxt = trim_str(tostring(data.json_text or ""))
				if jtxt == "" then
					pcall(function() ev:reply({ ok = false, error = t("window.toast_empty_input") }) end)
					return
				end
				run_import_dry_run(bstate, mode, jtxt)
				pcall(function() ev:reply({ ok = true }) end)
				return
			end
			safe_render_block(bstate)
			pcall(function() ev:reply({ ok = true }) end)
			return
		end

		if op == "force_leave_peer" then
			local branch = tostring(data.branch or "")
			local session_id = tostring(data.session_id or "")
			local worktree_path = tostring(data.worktree_path or "")
			if branch == "" or session_id == "" or worktree_path == "" then
				pcall(function()
					ev:reply({ ok = false, error = "missing force_leave_peer target" })
				end)
				return
			end
			local function finish_force_unbind(ok: boolean, err: string?)
				if not ok then
					local msg = if type(err) == "string" and err ~= "" then err else t("queue.toast_op_failed")
					cx:toast("error", t("queue.toast_op_failed"), msg)
					pcall(function()
						ev:reply({ ok = false, error = msg, toasted = true })
					end)
					return
				end
				local pane_id = tonumber(data.pane)
				if pane_id ~= nil then
					local bstate = running_blocks[pane_id]
					if bstate then
						bstate.member_picker = nil
						bstate.bind_report = nil
					end
				end
				cx:toast("success", t("queue.toast_force_left"), branch)
				refresh_dir(cwd, function(new_snap, _)
					pcall(function()
						ev:reply({
							ok = true,
							chip = make_chip_payload(new_snap),
						})
					end)
				end, nil)
			end
			if string.sub(session_id, 1, 4) == "agy:" then
				team_call({
					op = "leave",
					force_offline = true,
					sid = session_id,
					dir = worktree_path,
					branch = branch,
					common = snap.common_dir,
				}, function(reply)
					finish_force_unbind(reply.ok == true, reply.error)
				end)
			else
				run_write_cli(snap, worktree_path, {
					"panel-membership",
					"--action=leave",
					"--force-offline",
					"--session-id=" .. session_id,
					"--branch=" .. branch,
					"--worktree-path=" .. worktree_path,
				}, function(ok, _, err)
					finish_force_unbind(ok, err)
				end)
			end
			return
		end

		local cli_args: { string } = {}
		local ok_toast = ""

		if op == "todo_add" then
			local main_cwd = resolve_main_worktree_cwd_from_snap(snap)
			if not main_cwd then
				local msg = t("queue.toast_no_main_worktree")
				cx:toast("error", msg)
				pcall(function()
					ev:reply({ ok = false, error = msg, toasted = true })
				end)
				return
			end
			local title = tostring(data.title or "")
			if title == "" then
				pcall(function()
					ev:reply({ ok = false, error = "empty title" })
				end)
				return
			end
			target_cwd = main_cwd
			cli_args = { "todo", "add", "--title=" .. title }
			ok_toast = t("queue.toast_todo_added", { title = title })
		elseif op == "todo_assign" then
			local main_cwd = resolve_main_worktree_cwd_from_snap(snap)
			if not main_cwd then
				local msg = t("queue.toast_no_main_worktree")
				cx:toast("error", msg)
				pcall(function()
					ev:reply({ ok = false, error = msg, toasted = true })
				end)
				return
			end
			local branch = tostring(data.branch or "")
			if branch == "" then
				pcall(function()
					ev:reply({ ok = false, error = "missing branch" })
				end)
				return
			end
			target_cwd = main_cwd
			if data.id ~= nil then
				cli_args = { "todo", "assign", "--id", tostring(data.id), "--branch=" .. branch }
			elseif data.card_line ~= nil then
				cli_args = { "todo", "assign", "--card-line", tostring(data.card_line), "--branch=" .. branch }
				table.insert(cli_args, "--card-fingerprint=" .. tostring(data.card_fingerprint or ""))
			else
				pcall(function()
					ev:reply({ ok = false, error = "missing id or card_line" })
				end)
				return
			end
			ok_toast = t("queue.toast_todo_assigned", { branch = branch })
		elseif op == "todo_unbind" then
			local main_cwd = resolve_main_worktree_cwd_from_snap(snap)
			if not main_cwd then
				local msg = t("queue.toast_no_main_worktree")
				cx:toast("error", msg)
				pcall(function()
					ev:reply({ ok = false, error = msg, toasted = true })
				end)
				return
			end
			if data.id == nil then
				pcall(function()
					ev:reply({ ok = false, error = "missing id" })
				end)
				return
			end
			target_cwd = main_cwd
			cli_args = { "todo", "unbind", "--id", tostring(data.id) }
			if data.requeue_board == true then
				table.insert(cli_args, "--requeue-board")
			end
			ok_toast = t("queue.toast_todo_unbound", { id = tostring(data.id) })
		elseif op == "approve_pick" then
			if data.id == nil then
				pcall(function()
					ev:reply({ ok = false, error = "missing id" })
				end)
				return
			end
			target_cwd = resolve_main_worktree_cwd_from_snap(snap) or cwd
			cli_args = { "approve", "--id", tostring(data.id), "--expected-head=" .. tostring(data.head or "") }
			if data.direct_merge == true then
				table.insert(cli_args, "--direct-merge")
				ok_toast = t("queue.toast_approved_direct", { id = tostring(data.id) })
			else
				ok_toast = t("queue.toast_approved", { id = tostring(data.id) })
			end
		elseif op == "reject_note" then
			if data.id == nil then
				pcall(function()
					ev:reply({ ok = false, error = "missing id" })
				end)
				return
			end
			local req_id = tonumber(data.id)
			local req = find_request_by_id(snap, req_id)
			if req and not can_reject_request(req.status) then
				local msg = t("queue.toast_reject_forbidden")
				cx:toast("warning", msg)
				pcall(function()
					ev:reply({ ok = false, error = msg, toasted = true })
				end)
				return
			end
			target_cwd = resolve_main_worktree_cwd_from_snap(snap) or cwd
			cli_args = { "reject", "--id", tostring(data.id), "--expected-head=" .. tostring(data.head or "") }
			local note = tostring(data.note or "")
			if note ~= "" then
				table.insert(cli_args, "--note=" .. note)
			end
			ok_toast = t("queue.toast_rejected", { id = tostring(data.id) })
		elseif op == "rework_peer" then
			local main_cwd = resolve_main_worktree_cwd_from_snap(snap)
			if not main_cwd then
				local msg = t("queue.toast_no_main_worktree")
				cx:toast("error", msg)
				pcall(function()
					ev:reply({ ok = false, error = msg, toasted = true })
				end)
				return
			end
			local branch = tostring(data.branch or "")
			local feedback = tostring(data.feedback or "")
			if branch == "" or feedback == "" then
				pcall(function()
					ev:reply({ ok = false, error = "missing branch or feedback" })
				end)
				return
			end
			target_cwd = main_cwd
			cli_args = { "rework", "--branch=" .. branch, "--feedback=" .. feedback }
			ok_toast = t("queue.toast_rework_sent", { branch = branch })
		elseif op == "config_verify" or op == "config_cooldown" then
			local main_cwd = resolve_main_worktree_cwd_from_snap(snap)
			if not main_cwd then
				local msg = t("queue.toast_no_main_worktree")
				cx:toast("error", msg)
				pcall(function()
					ev:reply({ ok = false, error = msg, toasted = true })
				end)
				return
			end
			target_cwd = main_cwd
			if op == "config_cooldown" then
				local seconds = tostring(data.cooldown or "")
				if not string.match(seconds, "^%d+$") or #seconds > 9 then
					ev:reply({ ok = false, error = t("queue.invalid_cooldown") })
					return
				end
				cli_args = { "todo", "auto", "--cooldown=" .. seconds }
				ok_toast = t("queue.automation_updated")
			else
				local verify_cmd = tostring(data.verify_cmd or "")
				cli_args = { "config", "--verify-cmd=" .. verify_cmd }
				ok_toast = t("queue.toast_config_updated")
			end
		elseif op == "recover_extend" then
			if data.id == nil then
				pcall(function() ev:reply({ ok = false, error = "missing id" }) end)
				return
			end
			local extra = tonumber(data.extra_rounds) or 1
			target_cwd = resolve_main_worktree_cwd_from_snap(snap) or cwd
			cli_args = {
				"recover",
				"--id", tostring(data.id),
				"--action=extend_rework",
				"--extra-rounds=" .. tostring(math.clamp(math.floor(extra), 1, 5)),
				"--expected-head=" .. tostring(data.head or ""),
			}
			local note = tostring(data.note or "")
			if note ~= "" then
				table.insert(cli_args, "--note=" .. note)
			end
			ok_toast = t("queue.toast_extended", { id = tostring(data.id), rounds = tostring(math.clamp(math.floor(extra), 1, 5)) })
		elseif op == "recover_safety_return" then
			if data.id == nil then
				pcall(function() ev:reply({ ok = false, error = "missing id" }) end)
				return
			end
			local note = tostring(data.note or "")
			if note == "" then
				pcall(function() ev:reply({ ok = false, error = t("window.toast_empty_input") }) end)
				return
			end
			target_cwd = resolve_main_worktree_cwd_from_snap(snap) or cwd
			cli_args = {
				"recover",
				"--id", tostring(data.id),
				"--action=safety_return",
				"--confirm-safety-return",
				"--expected-head=" .. tostring(data.head or ""),
				"--note=" .. note,
			}
			ok_toast = t("queue.toast_safety_returned", { id = tostring(data.id) })
		else
			pcall(function()
				ev:reply({ ok = false, error = "unknown op: " .. op })
			end)
			return
		end

		run_write_cli(snap, target_cwd, cli_args, function(ok, cli_data, err)
			if not ok then
				cx:toast("error", t("queue.toast_op_failed"), err)
				pcall(function()
					ev:reply({ ok = false, error = err, toasted = true })
				end)
				return
			end
			if ok_toast ~= "" then
				cx:toast("success", ok_toast)
			end
			if type(cli_data) == "table" and type(cli_data.todo_sync_warning) == "string" and cli_data.todo_sync_warning ~= "" then
				cx:toast("warning", cli_data.todo_sync_warning)
			end
			refresh_dir(cwd, function(new_snap, _)
				pcall(function()
					ev:reply({
						ok = true,
						chip = make_chip_payload(new_snap),
					})
				end)
			end, nil)
		end)
	end

	local cached = snapshots_by_dir[norm_key(cwd)]
	if cached and cached.is_git == true then
		run_with_snap(cached)
	else
		refresh_dir(cwd, function(fresh_snap, _)
			run_with_snap(fresh_snap)
		end, nil)
	end
end

tern.on("message", function(ev: HostMessage, cx: EffectCx): any
	local data = ev.data
	if type(data) ~= "table" then
		return nil
	end
	if data.kind == "team" and (data.op == "tick" or data.op == "ack") then
		if data.op == "tick" then
			observe_fast(data.agents)
			for _, agent in data.agents do agent.interrupted = agy.take_turn(agent) end
		end
		local launches = data.launches
		data.launches = nil
		team_call(data, function(reply)
			for _, session in (reply.agy_sessions or {}) do
				agy.loaded(session.pane, session.sid, session.file)
				local command = launches and launches[tostring(session.pane)]
				local ok, err = pcall(agy.observe, session.pane, session.cwd, session.sid, session.file, command)
				if not ok then tern.log.warn(tostring(err)) end
			end
			for _, action in (reply.actions or {}) do agy.supersede(action.pane) end
			pcall(function() ev:reply(reply) end)
		end)
		return nil
	elseif data.kind == "resume_team" and type(data.token) == "string" then
		local launch = resume_tabs[data.token]
		resume_tabs[data.token] = nil
		return launch or {ok=false}
	elseif data.kind == "focus_cwd" and type(data.cwd) == "string" and data.cwd ~= "" then
		active_widget_cwd = data.cwd
		local cached = snapshots_by_dir[norm_key(data.cwd)]
		active_snapshot = if cached and cached.is_git then cached else nil
		pcall(tern.chrome.refresh)
		refresh_dir(data.cwd, function(snap, _)
			local chip = make_chip_payload(snap)
			chip.ok = true
			pcall(function()
				ev:reply(chip)
			end)
		end, nil)
		return nil
	elseif data.kind == "toggle_pause" then
		local cwd = if type(data.cwd) == "string" and data.cwd ~= "" then data.cwd else active_widget_cwd
		if cwd == "" then
			return { ok = false, error = "no active repository" }
		end
		local function run_toggle(snap: QueueSnapshot?)
			if not snap or not snap.is_git or not snap.initialized then
				local err_msg = if snap and type(snap.error) == "string" and snap.error ~= ""
					then snap.error
					else "repository not initialized"
				cx:toast("error", t("queue.toast_op_failed"), err_msg)
				pcall(function()
					ev:reply({ ok = false, error = err_msg, toasted = true })
				end)
				return
			end
			local is_paused = if snap.meta then snap.meta.paused else false
			local subcmd = if is_paused then "resume" else "pause"
			run_write_cli(snap, cwd, { subcmd }, function(ok, _, err)
				if ok then
					cx:toast("info", if is_paused then t("queue.toast_resumed") else t("queue.toast_paused"))
					refresh_dir(cwd, function(new_snap, _)
						pcall(function()
							ev:reply({
								ok = true,
								chip = make_chip_payload(new_snap),
							})
						end)
					end, nil)
				else
					cx:toast("error", t("queue.toast_op_failed"), err)
					pcall(function()
						ev:reply({ ok = false, error = err, toasted = true })
					end)
				end
			end)
		end

		local cached = snapshots_by_dir[norm_key(cwd)]
		if cached and cached.is_git == true and cached.initialized == true then
			run_toggle(cached)
		else
			refresh_dir(cwd, function(fresh_snap, err)
				if not fresh_snap then
					local err_msg = err or "refresh failed"
					cx:toast("error", t("queue.toast_op_failed"), err_msg)
					pcall(function()
						ev:reply({ ok = false, error = err_msg, toasted = true })
					end)
					return
				end
				run_toggle(fresh_snap)
			end, nil)
		end
		return nil
	elseif data.kind == "get_dispatchable_peers" then
		local cwd = if type(data.cwd) == "string" and data.cwd ~= "" then data.cwd else active_widget_cwd
		if cwd == "" then
			return { ok = false, error = "no active repository", peers = {} }
		end
		refresh_dir(cwd, function(snap, err)
			if not snap then
				pcall(function()
					ev:reply({ ok = false, error = err or "refresh failed", peers = {} })
				end)
				return
			end
			local peers, reason_summary = collect_dispatchable_peers(snap)
			pcall(function()
				ev:reply({
					ok = true,
					peers = peers,
					reason_summary = reason_summary,
					chip = make_chip_payload(snap),
				})
			end)
		end, nil)
		return nil
	elseif data.kind == "prompt_result" then
		handle_prompt_result(ev, cx, data)
		return nil
	end
	return nil
end)

-- ==========================================================================
-- Block UI Builders (`omp-merge.queue`)
-- ==========================================================================

local function execute_block_op(state: QueueBlockState, args: { string }, ok_toast: string?, require_main: boolean?)
	if state.busy_op then
		return
	end
	local target_cwd = state.cwd
	if require_main == true then
		local main_cwd = resolve_main_worktree_cwd(state)
		if not main_cwd then
			state.cx:toast("error", t("queue.toast_no_main_worktree"))
			return
		end
		target_cwd = main_cwd
	else
		local main_cwd = resolve_main_worktree_cwd(state)
		if main_cwd then
			target_cwd = main_cwd
		end
	end

	state.busy_op = true
	safe_render_block(state)
	run_write_cli(state.snap, target_cwd, args, function(ok, cli_data, err)
		state.busy_op = false
		local alive = (running_blocks[state.cx.pane] == state)
		if not ok then
			if alive then
				pcall(function()
					state.cx:toast("error", t("queue.toast_op_failed"), err)
				end)
			end
			safe_render_block(state)
			return
		end
		if alive and ok_toast and ok_toast ~= "" then
			pcall(function()
				state.cx:toast("success", ok_toast)
			end)
		end
		if alive and type(cli_data) == "table" and type(cli_data.todo_sync_warning) == "string" and cli_data.todo_sync_warning ~= "" then
			pcall(function()
				state.cx:toast("warning", cli_data.todo_sync_warning)
			end)
		end
		refresh_dir(state.cwd, function()
			safe_render_block(state)
		end, nil)
	end)
end

local function build_toolbar(state: QueueBlockState): Node
	local snap = state.snap
	local repo_name = if snap and snap.repo_name and snap.repo_name ~= ""
		then snap.repo_name
		else repo_short_name(state.cwd)
	local target_br = if snap and snap.meta then snap.meta.target_branch else "main"
	local compact = state.cx.cols < 72
	local left_items: { Node }
	if state.automation and snap and snap.initialized and snap.meta then
		local is_main = is_in_main_worktree(state, snap)
		left_items = {
			ui.node("text", {
				spans = {
					ui.span(t("queue.auto_topbar_title"), "strong"),
					ui.span("  |  ", "muted"),
					ui.span(repo_name .. " / ", "muted"),
					ui.span(target_br, "accent mono"),
				},
				truncate = "middle",
			}),
		}
		table.insert(left_items, if snap.meta.paused
			then ui.badge(t("widget.card_state_paused"), "warning")
			else ui.badge(t("widget.card_state_running"), "success"))
		if not is_main then
			table.insert(left_items, ui.badge(t("queue.auto_readonly_badge"), "warning"))
		end
	else
		left_items = {
			ui.node("text", {
				spans = {
					ui.span(repo_name, "strong"),
					ui.span("  →  ", "muted"),
					ui.span(target_br, "accent mono"),
				},
				truncate = "middle",
			}),
		}
	end
	local actions: { Node } = {}
	if snap and snap.initialized and snap.meta then
		local paused = snap.meta.paused
		local auto_on = snap.meta.todo_auto_dispatch
		if not state.automation then
			table.insert(left_items, if paused
				then ui.badge(t("widget.card_state_paused"), "warning")
				else ui.badge(t("widget.card_state_running"), "success"))
			if auto_on then
				table.insert(left_items, ui.badge(t("queue.badge_auto_on"), "info"))
			end
		end
		if state.automation then
			table.insert(actions, ui.button(t("queue.automation_back"), {
				keys = { "esc" }, title = t("queue.automation_back"), variant = "default", size = "sm",
				actions = { click = "automation" },
			}))
		elseif state.tab == "peers" then
			table.insert(actions, ui.button(state.bind_progress or t("queue.btn_bind_online"), {
				variant = "primary", size = "sm", title = t("queue.bind_online_hint"),
				busy = state.busy_op, actions = { click = "bind_online" },
			}))
		elseif state.tab == "todo" then
			table.insert(actions, ui.button(if state.cx.cols < 48 then "" else t("queue.btn_todo_add"), {
				icon = "plus", title = t("queue.btn_todo_add"), size = "sm",
				busy = state.busy_op, actions = { click = "todo_add" },
			}))
			table.insert(actions, ui.button(if compact then "" else t("queue.btn_todo_sync"), {
				icon = "list-checks", title = t("queue.btn_todo_sync"), variant = "quiet", size = "sm",
				busy = state.busy_op, actions = { click = "todo_sync" },
			}))
		else
			local gate = t("queue.btn_config_verify")
			local cmd = snap.meta.verify_cmd
			table.insert(actions, ui.button(if compact then "" else gate, {
				icon = "sliders", title = gate .. " · " .. (if cmd ~= "" then cmd else t("widget.card_verify_unset")),
				variant = "quiet", size = "sm", busy = state.busy_op, actions = { click = "config_verify" },
			}))
			local pause_label = if paused then t("queue.btn_resume") else t("queue.btn_pause")
			table.insert(actions, ui.button(if compact then "" else pause_label, {
				icon = if paused then "play" else "pause", title = pause_label, size = "sm",
				variant = if paused then "primary" else "quiet", busy = state.busy_op, actions = { click = "toggle_pause" },
			}))
		end
		if not state.automation then
			local label = t("queue.automation")
			table.insert(actions, ui.button(if compact then "" else label, {
				icon = "gear", title = label, variant = "quiet", size = "sm",
				actions = { click = "automation" },
			}))
		end
	end
	table.insert(actions, ui.button("", {
		icon = "repeat", title = t("queue.btn_refresh"), variant = "quiet", size = "sm",
		busy = state.loading, actions = { click = "refresh" },
	}))
	return ui.node("row", { key = "toolbar", role = "omq-toolbar", gap = "sm", justify = "between", wrap = true }, {
		ui.node("row", { key = "tb-left", gap = "sm", wrap = true }, left_items),
		ui.node("row", { key = "tb-right", gap = "xs", wrap = true }, actions),
	})
end

local function build_stats_bar(snap: QueueSnapshot, tab: string): Node
	if tab == "peers" then
		local online, offline, unbound, eligible = 0, 0, 0, 0
		for _, p in (snap.peers or {}) do
			if p.exists_in_git == false then
				continue
			elseif p.online then
				online += 1
			elseif p.session_id then
				offline += 1
			else
				unbound += 1
			end
			if p.dispatchable then eligible += 1 end
		end
		return ui.node("row", { key = "peer-stats", role = "omq-stats-bar" }, {
			ui.stats({
				{ label = t("queue.peer_live"), value = tostring(online), tone = if online > 0 then "success" else "muted" },
				{ label = t("queue.peer_inactive"), value = tostring(offline), tone = if offline > 0 then "warning" else "muted" },
				{ label = t("queue.peer_unbound"), value = tostring(unbound), tone = "muted" },
				{ label = t("queue.peer_dispatchable_yes"), value = tostring(eligible), tone = if eligible > 0 then "accent" else "muted" },
			}),
		})
	end
	local c = snap.counts
	if not c then
		return ui.col({})
	end
	return ui.node("row", { key = "stats-bar", role = "omq-stats-bar" }, {
		ui.stats({
			{ label = t("queue.stat_queued"), value = tostring(c.queued), tone = if c.queued > 0 then "info" else "muted" },
			{ label = t("queue.stat_running"), value = tostring(c.running), tone = if c.running > 0 then "accent" else "muted" },
			{ label = t("queue.stat_blocked"), value = tostring(c.blocked), tone = if c.blocked > 0 then "error" else "muted" },
			{ label = t("queue.stat_rework"), value = tostring(c.rework), tone = if c.rework > 0 then "warning" else "muted" },
			{ label = t("queue.stat_merged"), value = tostring(c.merged), tone = if c.merged > 0 then "success" else "muted" },
		}),
	})
end

local function build_onboarding(state: QueueBlockState): Node
	local snap = state.snap
	local wt_count = if snap and snap.worktrees then #snap.worktrees else 1
	local desc = if wt_count > 1
		then t("queue.uninit_desc", { count = wt_count })
		else t("queue.uninit_single_desc")

	local wt_rows: { Item } = {}
	if snap and snap.worktrees then
		for _, w in snap.worktrees do
			table.insert(wt_rows, {
				icon = "branch",
				label = tostring(w.branch or "(detached)"),
				detail = tostring(w.path or ""),
				value = string.sub(tostring(w.head_sha or ""), 1, 7),
			})
		end
	end

	local body: { Node } = {
		ui.card(t("queue.uninit_title"), {
			ui.text(desc),
			if #wt_rows > 0 then ui.list(wt_rows) else ui.col({}),
			ui.node("row", { key = "init-btns", gap = "sm", wrap = true }, {
				ui.button(t("queue.btn_init"), {
					variant = "primary",
					busy = state.busy_op,
					actions = { click = "init_default" },
				}),
				ui.button(t("queue.btn_init_gate"), {
					variant = "default",
					busy = state.busy_op,
					actions = { click = "init_gate" },
				}),
			}),
		}, { icon = "branch" }),
	}

	return ui.node("col", { key = "onboard", role = "omq-onboard", gap = "md", grow = 1 }, body)
end

local function lane_label(lane: string): string
	if lane == "pending" then
		return t("queue.todo_pending")
	elseif lane == "in_progress" then
		return t("queue.todo_working")
	elseif lane == "blocked" then
		return t("queue.todo_blocked")
	elseif lane == "history" then
		return t("queue.todo_history")
	end
	return todo_status_label(string.upper(lane))
end

local function build_todo_progress(board: TodoBoard): Node
	local done = board.counts.done
	local ratio = if board.total > 0 then done / board.total else 0
	local parts = {
		ui.node("progress", {
			value = ratio, tone = "success", grow = 1,
			label = t("queue.todo_progress", {
				done = tostring(done), total = tostring(board.total),
				percent = tostring(math.floor(done * 100 / math.max(board.total, 1))),
			}),
		}),
	}
	if board.counts.blocked > 0 then
		table.insert(parts, ui.node("badge", {
			text = string.format("%s %d", lane_label("blocked"), board.counts.blocked),
			tone = "error", actions = { click = "todo_lane=blocked" },
		}))
	end
	return ui.node("row", { key = "progress", role = "omq-stats-bar", gap = "sm", wrap = true }, parts)
end

local function todo_item(entry: TodoListEntry): Node
	local task = entry.task
	local title: string
	local ref: string
	local detail: { Span | string } = {}
	if task then
		title = task.title
		ref = "[T" .. tostring(task.id) .. "]"
		if entry.lane == "history" or entry.lane == "blocked" then
			table.insert(detail, ui.span(todo_status_label(task.status), todo_status_tone(task.status)))
		end
		if task.merge_request_id then
			local mr = task.merge_request
			local label = "#MR" .. tostring(task.merge_request_id)
			if mr then
				label ..= " " .. status_label(mr.status)
			end
			table.insert(detail, ui.span(label, if mr then status_tone(mr.status) else "info"))
		end
		if task.assigned_branch and task.assigned_branch ~= "" then
			table.insert(detail, task.assigned_branch)
		end
		if #detail == 0 then
			table.insert(detail, todo_status_label(task.status))
		end
	else
		local card = entry.card :: TodoCardItem
		title = card.title
		ref = "L" .. tostring(card.line_no)
		table.insert(detail, if entry.kind == "card" then todo_status_label("UNTRACKED") else t("queue.todo_manual"))
	end
	for i = #detail, 2, -1 do
		table.insert(detail, i, " · ")
	end
	return ui.node("item", {
		key = "todo:" .. entry.key, title = title,
		label = { ui.span(ref .. "  ", "mono muted"), ui.span(title, "strong") }, detail = detail,
	})
end

local function build_todo_board(state: QueueBlockState, snap: QueueSnapshot): Node
	local board = state.board
	local body: { Node } = {}
	if snap.todo and type(snap.todo.tracked_warning) == "string" and snap.todo.tracked_warning ~= "" then
		table.insert(body, ui.node("scroll", { key = "todo-warn-banner", role = "omq-todo-banner", max = { h = "4lines" } }, {
			ui.card(t("queue.todo_tracked_warning_title"), {
				ui.text(snap.todo.tracked_warning),
			}, { icon = "warn", tone = "error" }),
		}))
	end

	local selected = find_selected_todo(state)
	local columns: { Node } = {}
	local switches: { Node } = {}
	local n = 4 + (if board.counts.blocked > 0 then 1 else 0) + (if board.counts.history > 0 then 1 else 0)
	local compact = not selected or state.cx.cols < 19 * n
	for _, lane in TODO_LANES do
		local count = board.counts[lane]
		if count == 0 and (lane == "blocked" or lane == "history") then
			continue
		end
		local entries = board.lanes[lane]
		local active = selected and selected.lane == lane
		local tone = todo_status_tone(string.upper(lane))
		local label = lane_label(lane)
		local amount = if #entries < count then t("queue.todo_visible", {
			shown = tostring(#entries), total = tostring(count),
		}) else tostring(count)
		if compact then
			table.insert(switches, ui.node("badge", {
				key = lane, role = "omq-lane-switch", tone = tone, text = label .. " " .. amount,
				mark = if active then "selected" else nil,
				actions = if #entries > 0 then { click = "todo_lane=" .. lane } else nil,
			}))
			if not active then
				continue
			end
		end
		local content: { Node } = {}
		if not compact then
			table.insert(content, ui.node("row", { justify = "between", gap = "xs" }, {
				ui.text(ui.span(label, "strong")), ui.badge(amount, tone),
			}))
		end
		local items: { Node } = {}
		for _, entry in entries do
			table.insert(items, todo_item(entry))
		end
		-- Lists expect the full item node id. A capped list reveals keyboard selection in its own lane.
		local prefix = "main.board-split.board.lanes." .. lane .. ".cards.todo:"
		table.insert(content, ui.node("list", {
			key = "cards", grow = 1, max = { lines = 100 }, aria = label,
			selected = if selected and active then prefix .. selected.key else nil,
			empty = "—",
		}, items))
		table.insert(columns, ui.node("col", {
			key = lane, role = "omq-lane", gap = "sm", tone = tone, grow = 1, basis = 0,
		}, content))
	end
	if compact then
		table.insert(body, ui.node("row", { key = "switches", gap = "sm", wrap = true }, switches))
	end
	if selected then
		table.insert(body, ui.node("row", { key = "lanes", grow = 1, align = "stretch", gap = "sm" }, columns))
	else
		table.insert(body, ui.node("empty", { title = t("queue.filter_todo"), text = t("queue.empty_todo") }))
	end
	return ui.node("col", { key = "board", role = "omq-board", gap = "sm", grow = 1 }, body)
end

local function build_tabs(state: QueueBlockState, snap: QueueSnapshot, todo_count: number): Node
	local c = snap.counts
	return ui.node("tabs", {
		key = "tabs", role = "omq-tabs", active = state.tab,
		items = {
			{ id = "active", label = t("queue.filter_active"), badge = tostring(if c then c.active else 0) },
			{ id = "all", label = t("queue.filter_all"), badge = tostring(if c then c.total else 0) },
			{ id = "todo", label = t("queue.filter_todo"), badge = tostring(todo_count) },
			{ id = "peers", label = t("queue.filter_peers"), badge = tostring(if snap.peers then #snap.peers else 0) },
		},
	})
end

local function build_list(state: QueueBlockState, snap: QueueSnapshot): Node
	-- Tern drops the lowest priority first. Keep the row identity even if only one column fits.
	local content_node: Node
	if state.tab == "todo" then
		return build_todo_board(state, snap)
	elseif state.tab == "peers" then
		local cols: { Col } = {
			{ id = "branch", head = t("queue.col_branch"), grow = 1, truncate = "middle", priority = 10 },
			{ id = "role", head = t("queue.col_role") },
			{ id = "sha", head = t("queue.col_sha"), mono = true, priority = 3 },
			{ id = "dispatch", head = t("queue.col_dispatchable"), priority = 9 },
			{ id = "state", head = t("queue.col_status"), priority = 8 },
			{ id = "fast", head = "Fast", priority = 7, align = "center" },
		}
		local rows: { { Cell } | TableRow } = {}
		for _, p in (snap.peers or {}) do
			local st_txt, fast = peer_status(p)
			local st_badge: string
			local st_tone: string
			if p.exists_in_git == false then
				st_badge = t("queue.peer_missing")
				st_tone = "warning"
			else
				st_badge = if p.online then t("queue.peer_live") elseif p.session_id then t("queue.peer_inactive") else t("queue.peer_unbound")
				if p.session_id then st_badge = (if p.agent == "agy" then "agy" else "OMP") .. " · " .. st_badge end
				st_tone = if p.online then "success" else "muted"
			end
			local disp_cell: Cell
			if p.role == "main" then
				disp_cell = "-"
			elseif p.dispatchable == true then
				disp_cell = { badge = { text = t("queue.peer_dispatchable_yes"), tone = "success" } }
			else
				disp_cell = { badge = { text = t("queue.peer_dispatchable_no"), tone = "muted" } }
			end
			table.insert(rows, {
				id = "peer:" .. p.worktree_key,
				title = p.worktree_path,
				cells = {
					{
						text = p.branch, title = p.branch .. " · " .. st_txt, icon = "branch",
						tone = if p.role == "main" then "accent" elseif p.dispatchable then "success" elseif p.online then "info" else "muted",
					},
					if p.role == "main" then t("queue.peer_role_main") else t("queue.peer_role_dev"),
					p.short_sha,
					disp_cell,
					{ badge = { text = st_badge, tone = st_tone, title = st_txt } },
					fast or "—",
				},
			})
		end
		local sel_row = if state.selected_peer_key then ("peer:" .. state.selected_peer_key) else nil
		content_node = ui.table(cols, rows, {
			selectable = true,
			selected = sel_row,
			empty = t("queue.peer_offline"),
		})
	else
		local list = filtered_requests(snap, state.tab)
		local cols: { Col } = {
			{ id = "id", head = t("queue.col_id"), mono = true, priority = 10 },
			{ id = "branch", head = t("queue.col_branch"), grow = 1, truncate = "middle", priority = 9 },
			{ id = "sha", head = t("queue.col_sha"), mono = true, priority = 4 },
			{ id = "round", head = t("queue.col_round"), align = "center", mono = true },
			{ id = "status", head = t("queue.col_status"), priority = 8 },
			{ id = "updated", head = t("queue.col_updated"), align = "end", priority = 2 },
		}
		local rows: { { Cell } | TableRow } = {}
		for _, r in list do
			local tone = status_tone(r.status)
			local id_cell = if r.todo_task_id ~= nil
				then string.format("#%d [T%d]", r.id, r.todo_task_id)
				else "#" .. tostring(r.id)
			table.insert(rows, {
				id = "req:" .. tostring(r.id),
				title = r.summary,
				cells = {
					id_cell,
					{ text = r.source_branch, dot = tone, title = r.source_branch },
					r.short_sha,
					string.format("R%d/%d", r.round, r.max_rounds),
					{ badge = { text = status_label(r.status), tone = tone } },
					format_ago(r.updated_at),
				},
			})
		end
		local sel_row = if state.selected_id then ("req:" .. tostring(state.selected_id)) else nil
		content_node = ui.table(cols, rows, {
			selectable = true,
			selected = sel_row,
			empty = if state.tab == "active" then t("queue.empty_active") else t("queue.empty_all"),
		})
	end

	return ui.node("scroll", { key = "list-" .. state.tab, role = "omq-scroll", grow = 1 }, { content_node })
end

local function build_todo_board_summary(snap: QueueSnapshot): string
	local todo = snap.todo
	if not todo then
		return "TODO.md"
	end
	local eligible_cnt = if type(todo.eligible_worktrees) == "table" then #todo.eligible_worktrees else 0
	return t("queue.todo_board_summary", {
		file = if type(todo.todo_file) == "string" and todo.todo_file ~= "" then todo.todo_file else "TODO.md",
		auto = if todo.auto_dispatch then t("queue.todo_auto_enabled") else t("queue.todo_auto_disabled"),
		cooldown = tostring(todo.cooldown_sec or 20),
		eligible = tostring(eligible_cnt),
	})
end

local function build_request_diff_href(state: QueueBlockState, req: MergeRequestRef): string
	return build_diff_href(state, req.source_worktree, req.base_sha, req.head_sha, req.source_branch, req.id)
end

local function build_selected_todo_diff_href(state: QueueBlockState): string?
	local entry = find_selected_todo(state)
	local task = if entry then entry.task else nil
	if not task then
		return nil
	end
	if task.merge_request then
		return build_request_diff_href(state, task.merge_request)
	end
	if task.merge_request_id == nil and task.assigned_worktree ~= "" then
		return build_diff_href(state, task.assigned_worktree, nil, nil, task.assigned_branch, nil)
	end
	return nil
end

local function detail_pane(key: string, head: Node, sections: { Node }): Node
	-- Keep the actions reachable even if wrapping leaves only a few lines below the divider.
	return ui.node("scroll", { key = key, role = "omq-detail", grow = 1 }, {
		head,
		ui.node("col", { key = "detail-stack", role = "omq-detail-body", gap = "sm" }, sections),
	})
end

local function build_todo_detail(state: QueueBlockState, snap: QueueSnapshot): Node?
	local entry = find_selected_todo(state)
	if not entry then
		return nil
	end

	local board_summary = build_todo_board_summary(snap)

	if entry.card then
		local card = entry.card
		local pending = entry.kind == "card"
		local card_col = lane_label(entry.lane)
		local actions: { Node } = {}
		if pending then
			table.insert(actions, ui.button(t("queue.btn_todo_assign"), {
				keys = { "g" }, size = "sm", variant = "primary", busy = state.busy_op,
				actions = { click = "todo_assign" },
			}))
		end
		local head_bar = ui.node("row", { key = "todo-card-head", role = "omq-detail-head", justify = "between", align = "center" }, {
			ui.node("row", { key = "tch-left", role = "omq-task-badges", gap = "sm", align = "center" }, {
				ui.node("text", {
					spans = {
						ui.span("L" .. tostring(card.line_no) .. "  ", "mono accent"),
						ui.span(card.title, "strong"),
					},
					wrap = "word",
				}),
				ui.badge(if pending then todo_status_label("UNTRACKED") else t("queue.todo_manual"), if pending then "info" else "muted"),
			}),
			ui.node("row", { key = "tch-acts", gap = "xs", wrap = true, align = "center" }, actions),
		})

		local kv_rows: { { Spans } } = {
			{ t("queue.kv_todo_column"), card_col },
			{ t("queue.kv_todo_board"), ui.span(board_summary, "muted") },
		}

		local sections: { Node } = {
			ui.kv(kv_rows),
		}
		if type(card.body) == "string" and card.body ~= "" then
			table.insert(sections, ui.section(t("queue.kv_todo_body"), {
				ui.md(card.body, { run = false }),
			}))
		end

		return detail_pane("right-" .. entry.key, head_bar, sections)
	end

	local task = entry.task
	if not task then
		return nil
	end

	local left_badges: { Node } = {
		ui.node("text", {
			spans = {
				ui.span("[T" .. tostring(task.id) .. "]  ", "mono accent"),
				ui.span(task.title, "strong"),
			},
			wrap = "word",
		}),
		ui.badge(todo_status_label(task.status), todo_status_tone(task.status)),
	}
	if task.merge_request_id ~= nil then
		table.insert(left_badges, ui.badge("#MR" .. tostring(task.merge_request_id), "info"))
	end
	if is_board_dirty(task) then
		table.insert(left_badges, ui.badge(t("queue.badge_board_dirty"), "warning"))
	end

	local linked_mr = task.merge_request
	local acts: { Node } = {}
	if task.status == "PENDING" then
		table.insert(acts, ui.button(t("queue.btn_todo_assign"), {
			keys = { "g" },
			size = "sm",
			variant = "primary",
			busy = state.busy_op,
			actions = { click = "todo_assign" },
		}))
	end
	local has_assigned_wt = (type(task.assigned_worktree) == "string" and task.assigned_worktree ~= "")
	if has_assigned_wt then
		table.insert(acts, ui.button(t("queue.btn_focus_pane"), {
			keys = { "enter" },
			size = "sm",
			actions = { click = "focus_todo=" .. task.assigned_worktree },
		}))
	end
	if linked_mr or (task.merge_request_id == nil and has_assigned_wt) then
		table.insert(acts, ui.button(t("queue.btn_open_diff"), {
			keys = { "d" },
			size = "sm",
			actions = { click = "diff_todo" },
		}))
	end
	if can_unbind_todo_task(task) then
		table.insert(acts, ui.button(t("queue.btn_todo_unbind"), {
			keys = { "x" },
			size = "sm",
			variant = "danger",
			busy = state.busy_op,
			actions = { click = "todo_unbind" },
		}))
	end

	local head_bar = ui.node("row", { key = "todo-task-head", role = "omq-detail-head", justify = "between", align = "center" }, {
		ui.node("row", { key = "tth-left", role = "omq-task-badges", gap = "sm", align = "center" }, left_badges),
		ui.node("row", { key = "tth-acts", gap = "xs", wrap = true, align = "center" }, acts),
	})

	local mr_cell: Spans = "-"
	if task.merge_request_id ~= nil then
		if linked_mr then
			mr_cell = ui.span(
				string.format("#MR%d · %s", linked_mr.id, status_label(linked_mr.status)),
				status_tone(linked_mr.status)
			)
		else
			mr_cell = ui.span("#MR" .. tostring(task.merge_request_id), "mono info")
		end
	end

	local kv_rows: { { Spans } } = {
		{
			t("queue.kv_todo_column"),
			if type(task.source_column) == "string" and task.source_column ~= "" then task.source_column else "-",
		},
		{
			t("queue.kv_todo_branch"),
			if type(task.assigned_branch) == "string" and task.assigned_branch ~= ""
				then ui.span(task.assigned_branch, "mono accent")
				else "-",
		},
		{
			t("queue.kv_source"),
			if type(task.assigned_worktree) == "string" and task.assigned_worktree ~= ""
				then ui.span(task.assigned_worktree, "mono")
				else "-",
		},
		{ t("queue.kv_todo_mr"), mr_cell },
		{ t("queue.kv_todo_origin"), if type(task.origin) == "string" and task.origin ~= "" then task.origin else "-" },
		{ t("queue.kv_todo_updated"), format_ago(task.updated_at) },
		{ t("queue.kv_todo_board"), ui.span(board_summary, "muted") },
	}
	if type(task.note) == "string" and task.note ~= "" then
		table.insert(kv_rows, { t("queue.kv_todo_note"), task.note })
	end

	local sections: { Node } = {
		ui.kv(kv_rows),
	}
	if type(task.body) == "string" and task.body ~= "" then
		table.insert(sections, ui.section(t("queue.kv_todo_body"), {
			ui.md(task.body, { run = false }),
		}))
	end

	return detail_pane("right-task-" .. tostring(task.id), head_bar, sections)
end

local function build_peer_detail(state: QueueBlockState, snap: QueueSnapshot): Node?
	local sel_peer = find_peer(snap, state.selected_peer_key)
	if not sel_peer then
		return nil
	end

	local picker = state.member_picker
	if picker and not picker_matches(picker, snap, sel_peer) then
		picker = nil
	end
	local peer_acts: { Node } = {}
	local sections: { Node } = {}
	local can_manage = can_manage_member(snap, sel_peer)
	local can_resume = can_resume_peer(snap, sel_peer)
	local can_force_unbind = can_force_unbind_offline(snap, sel_peer)
	local key = sel_peer.worktree_key
	local show_more = state.more_peer_key == key
	local focus_first = sel_peer.online or not (can_manage or can_resume or can_force_unbind)
	if sel_peer.exists_in_git == false then
		-- Removed worktree kept only because an active MR/TODO still references it.
	elseif picker then
		table.insert(peer_acts, ui.button(t("queue.btn_cancel_member"), {
			keys = { "b" }, size = "sm", busy = state.busy_op, actions = { click = "manage_member=" .. key },
		}))
	else
		local function focus_button(): Node
			return ui.button(t("queue.btn_focus_pane"), {
				keys = { "enter" }, size = "sm", variant = if focus_first then "primary" else "quiet",
				actions = { click = "focus_peer=" .. sel_peer.worktree_path },
			})
		end
		if focus_first then
			table.insert(peer_acts, focus_button())
		elseif sel_peer.session_id then
			if can_resume then
				table.insert(peer_acts, ui.button(t("queue.btn_resume_peer"), {
					keys = { "s" }, size = "sm", variant = "primary", busy = resuming[key],
					actions = { click = "resume_peer=" .. sel_peer.session_id },
				}))
			end
			if can_force_unbind then
				table.insert(peer_acts, ui.button(t("queue.btn_force_unbind_offline"), {
					keys = { "b" }, size = "sm", variant = "danger", busy = state.busy_op,
					actions = { click = "force_unbind_peer=" .. key },
				}))
			end
		else
			table.insert(peer_acts, ui.button(t("queue.btn_bind_peer"), {
				keys = { "b" }, size = "sm", variant = "primary", busy = state.busy_op,
				actions = { click = "manage_member=" .. key },
			}))
		end
		table.insert(peer_acts, ui.button(if show_more then t("queue.btn_less") else t("queue.btn_more"), {
			size = "sm", variant = "quiet", on = show_more, actions = { click = "peer_more=" .. key },
		}))
		if show_more then
			local secondary: { Node } = {}
			if not focus_first then table.insert(secondary, focus_button()) end
			table.insert(secondary, ui.button(t("queue.btn_open_diff"), {
				keys = { "d" }, size = "sm", actions = { click = "diff_peer=" .. sel_peer.worktree_path },
			}))
			if sel_peer.role ~= "main" and sel_peer.branch ~= "" and sel_peer.branch ~= "(detached)" then
				table.insert(secondary, ui.button(t("queue.btn_rework"), {
					size = "sm", busy = state.busy_op, actions = { click = "rework_peer=" .. sel_peer.branch },
				}))
			end
			if can_manage and sel_peer.session_id then
				table.insert(secondary, ui.button(t("queue.btn_leave_peer"), {
					keys = { "b" }, size = "sm", busy = state.busy_op, actions = { click = "manage_member=" .. key },
				}))
			end
			table.insert(sections, ui.node("row", { key = "peer-extra", gap = "xs", wrap = true }, secondary))
		end
	end

	local head_bar = ui.node("row", { key = "peer-head", role = "omq-detail-head", justify = "between", align = "center", wrap = true }, {
		ui.node("text", {
			spans = {
				ui.span(sel_peer.branch, "strong accent"),
				ui.span("  " .. sel_peer.short_sha, "mono muted"),
			},
		}),
		ui.node("row", { key = "peer-acts", gap = "xs", wrap = true }, peer_acts),
	})

	local dispatch_span: Spans
	if sel_peer.role == "main" then
		dispatch_span = ui.span(t("queue.peer_role_main"), "muted")
	elseif sel_peer.dispatchable == true then
		dispatch_span = ui.span(t("queue.peer_dispatchable_yes"), "success")
	else
		local reason = if type(sel_peer.ineligible_reason) == "string" and sel_peer.ineligible_reason ~= ""
			then (t("queue.peer_dispatchable_no") .. " · " .. sel_peer.ineligible_reason)
			else t("queue.peer_dispatchable_no")
		dispatch_span = ui.span(reason, "warning")
	end

	local kv_rows: { { Spans } } = {
		{ t("queue.kv_omp_instance"), (peer_status(sel_peer)) },
		{ t("queue.kv_session"), if sel_peer.session_id then ui.span(sel_peer.session_id, "mono") else t("queue.peer_join_hint") },
		{
			t("queue.kv_active_task"),
			if sel_peer.active_task_id then "[T" .. tostring(sel_peer.active_task_id) .. "] " .. (sel_peer.active_task_title or "") else "-",
		},
		{ t("queue.kv_todo_mr"), if sel_peer.active_mr_id then ui.span("#MR" .. tostring(sel_peer.active_mr_id), "mono info") else "-" },
		{ t("queue.kv_dispatchable"), dispatch_span },
		{
			t("queue.kv_worktree_state"),
			if sel_peer.dirty then ui.span(t("queue.peer_dirty"), "warning") else ui.span(t("queue.peer_clean"), "success"),
		},
		{ t("queue.kv_role"), if sel_peer.role == "main" then t("queue.peer_role_main") else t("queue.peer_role_dev") },
		{
			t("queue.kv_todo_updated"),
			if type(sel_peer.state_changed_at) == "number" and sel_peer.state_changed_at > 0
				then t("queue.duty_state_duration", { secs = tostring(math.max(0, math.floor(os.time() - sel_peer.state_changed_at / 1000))) })
				else format_ago(sel_peer.updated_at),
		},
		{ t("queue.kv_source"), ui.span(sel_peer.worktree_path, "mono") },
	}

	if picker then
		local choices = picker.choices
		if not choices or #choices == 0 then
			table.insert(sections, ui.node("text", { spans = {
				ui.span(if choices then t("queue.no_omp_choice") else t("queue.finding_omp"), "muted"),
			}, wrap = "word" }))
			if choices and picker.diagnostics and #picker.diagnostics > 0 then
				local diag_rows: { Node } = {}
				for _, d in picker.diagnostics do
					table.insert(diag_rows, ui.node("text", {
						spans = { ui.span(t("queue.agy_diag_prefix", { pane = d.pane, reason = d.error }), "warning") },
						wrap = "word",
					}))
				end
				table.insert(sections, ui.node("col", { key = "member-diags", gap = "xs" }, diag_rows))
			end
		else
			local rows: { Node } = {}
			for _, c in choices do
				table.insert(rows, ui.node("row", { key = "member-" .. c.pane, gap = "sm", align = "center", wrap = true }, {
					ui.button(if picker.owner then t("queue.confirm_leave_peer") else t("queue.btn_bind_peer"), {
						size = "sm", busy = state.busy_op, actions = { click = "select_member=" .. c.pane .. ":" .. c.session },
					}),
					ui.node("text", { spans = { ui.span(c.title, "strong"), ui.span("  #" .. c.pane, "muted") } }),
					ui.node("text", { spans = { ui.span(c.session, "mono") } }),
				}))
			end
			table.insert(sections, ui.section(if picker.owner then t("queue.leave_confirm") else t("queue.choose_omp"), rows))
		end
	end
	table.insert(sections, ui.kv(kv_rows))
	return detail_pane("right-peer", head_bar, sections)
end

local function build_detail(state: QueueBlockState, snap: QueueSnapshot): Node?
	if state.tab == "todo" then
		return build_todo_detail(state, snap)
	end
	if state.tab == "peers" then
		return build_peer_detail(state, snap)
	end

	local req = find_selected_request(state)
	if not req then
		return nil
	end

	local action_btns: { Node } = {
		ui.button(t("queue.btn_focus_pane"), {
			keys = { "enter" },
			size = "sm",
			actions = { click = "focus_req" },
		}),
		ui.button(t("queue.btn_open_diff"), {
			keys = { "d" },
			size = "sm",
			actions = { click = "diff_req" },
		}),
	}

	if req.status == "BLOCKED_HUMAN" or req.status == "CHANGES_REQUESTED" then
		table.insert(action_btns, ui.button(t("queue.btn_approve"), {
			keys = { "a" },
			size = "sm",
			variant = "primary",
			busy = state.busy_op,
			actions = { click = "approve_req" },
		}))
	end
	if can_reject_request(req.status) then
		table.insert(action_btns, ui.button(t("queue.btn_reject"), {
			keys = { "x" },
			size = "sm",
			variant = "danger",
			busy = state.busy_op,
			actions = { click = "reject_req" },
		}))
	end
	if req.status == "BLOCKED_HUMAN" and is_safety_blocked_req(req) then
		table.insert(action_btns, ui.button(t("queue.btn_safety_return"), {
			keys = { "y" },
			size = "sm",
			variant = "danger",
			busy = state.busy_op,
			actions = { click = "safety_return" },
		}))
	elseif req.status == "BLOCKED_HUMAN" then
		table.insert(action_btns, ui.button(t("queue.btn_extend_rework"), {
			keys = { "w" },
			size = "sm",
			variant = "primary",
			busy = state.busy_op,
			actions = { click = "extend_rework" },
		}))
		table.insert(action_btns, ui.button(t("queue.btn_supplement_evidence"), {
			keys = { "e" },
			size = "sm",
			busy = state.busy_op,
			actions = { click = "supplement_evidence" },
		}))
	end
	if req.status == "REJECTED" or req.status == "REVIEWING" or req.status == "CHANGES_REQUESTED"
		or (req.status == "BLOCKED_HUMAN" and not is_hard_safety_req(req) and not is_round_exhausted_for_requeue(state, req)) then
		table.insert(action_btns, ui.button(t("queue.btn_requeue"), {
			keys = { "u" },
			size = "sm",
			busy = state.busy_op,
			actions = { click = "requeue_req" },
		}))
	end

	local head_left_nodes: { Node } = {
		ui.node("text", {
			spans = {
				ui.span(t("queue.detail_head", { id = req.id, branch = req.source_branch }), "strong"),
			},
			wrap = "word",
		}),
		ui.badge(status_label(req.status), status_tone(req.status)),
	}
	if req.todo_task_id ~= nil then
		table.insert(head_left_nodes, ui.badge("[T" .. tostring(req.todo_task_id) .. "]", "info"))
	end

	local head_bar = ui.node("row", { key = "detail-head", role = "omq-detail-head", justify = "between", align = "center" }, {
		ui.node("row", { key = "dh-left", role = "omq-task-badges", gap = "sm", align = "center" }, head_left_nodes),
		ui.node("row", { key = "dh-acts", gap = "xs", wrap = true, align = "center" }, action_btns),
	})

	local conflict_span: Span
	if req.conflict_status == "clean" then
		conflict_span = ui.span(t("queue.conflict_clean"), "success")
	elseif req.conflict_status == "conflict" then
		conflict_span = ui.span(t("queue.conflict_hit"), "strong error")
	else
		conflict_span = ui.span(t("queue.conflict_unknown"), "muted")
	end

	local verify_cmd = if snap.meta and snap.meta.verify_cmd ~= ""
		then snap.meta.verify_cmd
		else t("widget.card_verify_unset")

	local kv_items: { { Spans } } = {
		{ t("queue.kv_source"), ui.span(req.source_worktree, "mono") },
		{ t("queue.kv_commit"), ui.span(req.head_sha, "mono accent") },
		{ t("queue.kv_round"), t("queue.round_fmt", { round = req.round, max = req.max_rounds }) },
		{ t("queue.kv_conflict"), conflict_span },
		{ t("queue.kv_verify_cmd"), ui.span(verify_cmd, "mono") },
	}
	if req.todo_task_id ~= nil then
		local linked_task = find_todo_task_by_id(snap, req.todo_task_id)
		local task_text = if linked_task
			then string.format("[T%d] %s", linked_task.id, linked_task.title)
			else "[T" .. tostring(req.todo_task_id) .. "]"
		table.insert(kv_items, { t("queue.kv_todo_task"), ui.span(task_text, "info") })
	end
	if type(req.merged_sha) == "string" and req.merged_sha ~= "" then
		table.insert(kv_items, { t("queue.kv_merged_sha"), ui.span(req.merged_sha, "mono success") })
	end
	if type(req.blocked_reason) == "string" and req.blocked_reason ~= "" then
		table.insert(kv_items, { t("queue.kv_blocked_reason"), ui.span(blocked_reason_label(req.blocked_reason), if is_safety_blocked_req(req) then "strong error" else "warning") })
	end
	if type(req.rework_category) == "string" and req.rework_category ~= "" then
		table.insert(kv_items, { t("queue.kv_rework_category"), ui.span(req.rework_category, "accent") })
	end

	local sections: { Node } = {
		ui.kv(kv_items),
	}

	local bsnap = req.budget_snapshot
	local chist = req.chain_history
	if type(bsnap) == "table" or (type(chist) == "table" and #chist > 0) then
		local chain_kv: { { Spans } } = {}
		if type(chist) == "table" and #chist > 0 then
			local parts: { string } = {}
			for _, h in chist do
				table.insert(parts, "#" .. tostring(h.id) .. "(" .. tostring(h.status or "") .. ")")
			end
			table.insert(chain_kv, { t("queue.chain_history_label"), ui.span(table.concat(parts, " -> "), "mono") })
		end
		if type(bsnap) == "table" then
			local pol_txt = if bsnap.round_policy == "categorized" then t("queue.auto_gate_policy_categorized") else t("queue.auto_gate_policy_legacy")
			table.insert(chain_kv, { t("queue.chain_budget_policy"), ui.span(pol_txt, "info") })
			table.insert(chain_kv, { t("queue.chain_budget_dev"), tostring(bsnap.dev_reviews_used or 0) .. " / " .. tostring(bsnap.max_dev_reviews or 5) })
			table.insert(chain_kv, { t("queue.chain_budget_missed"), tostring(bsnap.review_missed_used or 0) .. " / " .. tostring(bsnap.max_review_missed or 2) })
			table.insert(chain_kv, { t("queue.chain_budget_base"), tostring(bsnap.base_changed_used or 0) .. " / " .. tostring(bsnap.max_base_changed or 2) })
			table.insert(chain_kv, { t("queue.chain_budget_evidence"), tostring(bsnap.evidence_supplements_used or 0) .. " / " .. tostring(bsnap.max_evidence_supplements or 2) })
			table.insert(chain_kv, { t("queue.chain_budget_pre"), tostring(bsnap.pre_reviews_used or 0) .. " / " .. tostring(bsnap.max_pre_reviews or 3) })
			table.insert(chain_kv, { t("queue.chain_budget_total"), tostring(bsnap.total_formal_rounds or 0) .. " / " .. tostring(bsnap.max_total_rounds or 8) })
		end
		table.insert(sections, ui.card(t("queue.chain_card_title"), { ui.kv(chain_kv) }, { icon = "branch", tone = "info" }))
	end

	local open_f = req.open_findings
	local resolved_f = req.resolved_findings
	if (type(open_f) == "table" and #open_f > 0) or (type(resolved_f) == "table" and #resolved_f > 0) then
		local f_nodes: { Node } = {}
		if type(open_f) == "table" and #open_f > 0 then
			table.insert(f_nodes, ui.node("text", { spans = { ui.span(t("queue.findings_open_head", { count = tostring(#open_f) }), "strong error") } }))
			local oitems: { Item } = {}
			for _, f in open_f do
				table.insert(oitems, {
					icon = "warn",
					label = tostring(f.id or "?") .. " · " .. tostring(f.category or ""),
					detail = tostring(f.description or ""),
					tone = "error",
				})
			end
			table.insert(f_nodes, ui.list(oitems))
		end
		if type(resolved_f) == "table" and #resolved_f > 0 then
			table.insert(f_nodes, ui.node("text", { spans = { ui.span(t("queue.findings_resolved_head", { count = tostring(#resolved_f) }), "strong success") } }))
			local ritems: { Item } = {}
			for _, f in resolved_f do
				table.insert(ritems, {
					icon = "check",
					label = tostring(f.id or "?") .. " · " .. tostring(f.category or ""),
					detail = tostring(f.description or ""),
					tone = "success",
				})
			end
			table.insert(f_nodes, ui.list(ritems))
		end
		table.insert(sections, ui.card(t("queue.findings_card_title"), f_nodes, { icon = "list-checks", tone = if type(open_f) == "table" and #open_f > 0 then "warning" else "success" }))
	end

	local function format_score_pct(raw: number?): (string, number)
		if type(raw) ~= "number" then
			return "-", 0
		end
		local pct = if raw <= 1.0 then raw * 100 else raw
		local ratio = math.clamp(pct / 100, 0, 1)
		return string.format("%.1f%%", pct), ratio
	end

	local function verify_gate_status_span(r: MergeRequestItem, s: QueueSnapshot): Span
		local has_cmd = (s.meta ~= nil and s.meta.verify_cmd ~= "")
		if not has_cmd then
			return ui.span(t("widget.card_verify_unset"), "muted")
		end
		if r.status == "MERGED" then
			return ui.span(t("queue.rd_verify_passed"), "success")
		elseif r.status == "VERIFYING" then
			return ui.span(t("queue.rd_verify_running"), "accent")
		elseif r.verify_log ~= "" and (r.status == "CHANGES_REQUESTED" or r.status == "BLOCKED_HUMAN" or r.status == "REJECTED") then
			return ui.span(t("queue.rd_verify_failed"), "error")
		end
		return ui.span(t("queue.rd_verify_pending"), "muted")
	end

	local rd = req.review_detail
	if rd ~= nil then
		local src_label = if rd.decision_source == "human" or rd.human_override == true
			then t("queue.rd_source_human")
			elseif rd.decision_source == "judge" then t("queue.rd_source_judge")
			else t("queue.rd_source_main")
		local src_tone = if rd.decision_source == "human" or rd.human_override == true
			then "warning"
			elseif rd.decision_source == "judge" then "accent"
			else "info"
		local pol_label = if rd.judge_policy == "tiered"
			then t("queue.auto_policy_tiered")
			else t("queue.auto_policy_strict")
		local route_label = "-"
		local route_tone = "muted"
		if rd.risk_route == "clear" then
			route_label = t("queue.rd_route_clear")
			route_tone = "success"
		elseif rd.risk_route == "evidence" then
			route_label = t("queue.rd_route_evidence")
			route_tone = "warning"
		elseif rd.risk_route == "fix" then
			route_label = t("queue.rd_route_fix")
			route_tone = "warning"
		elseif rd.risk_route == "manual" then
			route_label = t("queue.rd_route_manual")
			route_tone = "error"
		elseif rd.risk_route == "invalid" then
			route_label = t("queue.rd_route_invalid")
			route_tone = "error"
		end

		local rd_round = if type(rd.round) == "number" then rd.round else req.round
		local rd_max = if type(rd.max_rounds) == "number" then rd.max_rounds else req.max_rounds
		local rd_rem = if type(rd.remaining_rounds) == "number" then rd.remaining_rounds else math.max(0, rd_max - rd_round)

		local rd_kv: { { Spans } } = {
			{ t("queue.rd_source"), ui.span(src_label, src_tone .. " strong") },
			{ t("queue.rd_model"), ui.span(if rd.judge_model and rd.judge_model ~= "" then rd.judge_model else "-", "mono") },
			{ t("queue.rd_policy"), ui.span(pol_label, "accent") },
			{ t("queue.rd_route"), ui.span(route_label, route_tone) },
			{ t("queue.kv_round"), t("queue.rd_round_detail", { round = tostring(rd_round), max = tostring(rd_max), remaining = tostring(rd_rem) }) },
			{ t("queue.rd_verify_gate"), verify_gate_status_span(req, snap) },
		}

		local rd_children: { Node } = { ui.kv(rd_kv) }

		local is_supplement = (rd.risk_route == "evidence" or rd.verdict == "supplement")
		if is_supplement then
			local sup_nodes: { Node } = {
				ui.node("row", { key = "rd-sup-head", gap = "sm", align = "center", wrap = true }, {
					ui.badge(t("queue.rd_supplement_badge"), "warning"),
					ui.node("text", {
						spans = { ui.span(t("queue.rd_round_detail", { round = tostring(rd_round), max = tostring(rd_max), remaining = tostring(rd_rem) }), "muted") },
					}),
				}),
			}
			if type(rd.reason) == "string" and rd.reason ~= "" then
				table.insert(sup_nodes, ui.node("text", {
					spans = { ui.span(t("queue.rd_supplement_missing") .. ": ", "strong"), ui.span(rd.reason, "warning") },
					wrap = "word",
				}))
			end
			if type(rd.suggested_evidence) == "string" and rd.suggested_evidence ~= "" then
				table.insert(sup_nodes, ui.node("text", {
					spans = { ui.span(t("queue.rd_supplement_next") .. ": ", "strong"), ui.span(rd.suggested_evidence, "info") },
					wrap = "word",
				}))
			end
			table.insert(rd_children, ui.node("col", { key = "rd-sup-box", role = "omq-auto-callout", gap = "xs" }, sup_nodes))
		end

		local thrs = rd.thresholds or {}
		local scores = rd.scores or {}
		local passed = rd.passed or {}

		local function score_row(key: string, label: string, score_val: number?, thr_val: number?, pass_val: boolean?, applicable: boolean): Node
			if not applicable then
				return ui.node("row", { key = key, role = "omq-review-score", justify = "between", align = "center", gap = "sm", wrap = true }, {
					ui.node("text", { spans = { ui.span(label, "strong") } }),
					ui.badge(t("queue.rd_not_applicable"), "muted"),
				})
			end
			local s_txt, s_ratio = format_score_pct(score_val)
			local t_num = if type(thr_val) == "number" then math.floor(thr_val) else 95
			local badge_txt = if pass_val == true then t("queue.rd_pass") elseif pass_val == false then t("queue.rd_fail") else "-"
			local badge_tone = if pass_val == true then "success" elseif pass_val == false then "error" else "muted"
			local row_children: { Node } = {
				ui.node("row", { justify = "between", align = "center", gap = "sm", wrap = true }, {
					ui.node("text", { spans = { ui.span(label, "strong") } }),
					ui.node("row", { gap = "xs", align = "center" }, {
						ui.node("text", { spans = { ui.span(t("queue.rd_score_vs_thr", { score = s_txt, threshold = tostring(t_num) }), "mono") } }),
						ui.badge(badge_txt, badge_tone),
					}),
				}),
			}
			if type(score_val) == "number" then
				table.insert(row_children, ui.node("progress", { value = s_ratio, tone = badge_tone, grow = 1 }))
			end
			return ui.node("col", { key = key, role = "omq-review-score", gap = "xs" }, row_children)
		end

		local sens_app = (rd.sensitive_applicable ~= false)
		table.insert(rd_children, ui.node("text", { spans = { ui.span(t("queue.rd_scores_head"), "strong muted") } }))
		table.insert(rd_children, score_row("rd-sc-rev", t("queue.auto_thr_review"), scores.review, thrs.review_pct, passed.review, true))
		table.insert(rd_children, score_row("rd-sc-tst", t("queue.auto_thr_tests"), scores.tests, thrs.tests_pct, passed.tests, true))
		table.insert(rd_children, score_row("rd-sc-sen", t("queue.auto_thr_sensitive"), scores.sensitive, thrs.sensitive_pct, passed.sensitive, sens_app))

		local rd_matches = rd.sensitive_matches or req.sensitive_matches
		if type(rd_matches) == "table" and #rd_matches > 0 then
			local m_items: { Item } = {}
			for _, m in rd_matches do
				local r_txt = table.concat(m.rules or {}, ", ")
				table.insert(m_items, { icon = "shield-alert", label = m.file, detail = r_txt, tone = "warning" })
			end
			table.insert(rd_children, ui.node("text", { spans = { ui.span(t("queue.rd_sensitive_rules"), "strong muted") } }))
			table.insert(rd_children, ui.list(m_items))
		end

		if not is_supplement and type(rd.reason) == "string" and rd.reason ~= "" then
			table.insert(rd_children, ui.node("text", {
				spans = { ui.span(t("queue.rd_reason") .. ": ", "strong"), ui.span(rd.reason, "muted") },
				wrap = "word",
			}))
		end
		if not is_supplement and type(rd.suggested_evidence) == "string" and rd.suggested_evidence ~= "" then
			table.insert(rd_children, ui.node("text", {
				spans = { ui.span(t("queue.rd_suggested_evidence") .. ": ", "strong"), ui.span(rd.suggested_evidence, "info") },
				wrap = "word",
			}))
		end

		local card_tone = if req.status == "APPROVED" or req.status == "MERGED"
			then "success"
			elseif req.status == "BLOCKED_HUMAN" or req.status == "REJECTED" then "error"
			elseif req.status == "CHANGES_REQUESTED" then "warning"
			else "info"
		table.insert(sections, ui.card(t("queue.rd_title"), rd_children, { icon = "list-checks", tone = card_tone }))
	elseif req.status == "MERGED" or req.status == "REJECTED" or req.status == "BLOCKED_HUMAN"
		or req.status == "CHANGES_REQUESTED" or req.status == "APPROVED" or req.review_feedback ~= "" then
		table.insert(sections, ui.card(t("queue.auto_legacy_review_title"), {
			ui.node("text", { spans = { ui.span(t("queue.auto_legacy_review_desc"), "muted") }, wrap = "word" }),
		}, { icon = "info", tone = "muted" }))
	end

	if req.sensitive_hits and #req.sensitive_hits > 0 then
		local match_map: { [string]: string } = {}
		for _, m in (req.sensitive_matches or {}) do
			if type(m.file) == "string" and type(m.rules) == "table" then
				match_map[m.file] = table.concat(m.rules, ", ")
			end
		end
		local sens_items: { Item } = {}
		for _, sp in req.sensitive_hits do
			table.insert(sens_items, { icon = "shield-alert", label = sp, detail = match_map[sp], tone = "error" })
		end
		table.insert(sections, ui.card(t("queue.kv_sensitive"), {
			ui.list(sens_items),
		}, { icon = "shield-alert", tone = "error" }))
	end

	if req.review_feedback ~= "" then
		table.insert(sections, ui.card(t("queue.kv_feedback"), {
			ui.md(req.review_feedback, { run = false }),
		}, {
			icon = "info",
			tone = if req.status == "BLOCKED_HUMAN" then "error" elseif req.status == "CHANGES_REQUESTED" then "warning" else "info",
		}))
	end

	if req.summary ~= "" then
		table.insert(sections, ui.section(t("queue.kv_summary"), {
			ui.md(req.summary, { run = false }),
		}))
	end

	if req.test_notes ~= "" then
		table.insert(sections, ui.section(t("queue.kv_test_notes"), {
			ui.md(req.test_notes, { run = false }),
		}))
	end

	if req.verify_log ~= "" then
		table.insert(sections, ui.section(t("queue.kv_verify_log"), {
			ui.code(req.verify_log, "text"),
		}))
	end

	local cfiles = req.changed_files or {}
	if #cfiles > 0 then
		local fitems: { Item } = {}
		for i, fp in cfiles do
			if i > 40 then
				break
			end
			table.insert(fitems, {
				icon = "file",
				label = ui.path(fp, req.source_worktree),
			})
		end
		table.insert(sections, ui.section(t("queue.kv_files", { count = #cfiles }), {
			ui.list(fitems),
		}))
	end

	local req_events: { Item } = {}
	for _, ev in (snap.events or {}) do
		if ev.request_id == req.id then
			local tr = ""
			if ev.from_status and ev.to_status then
				tr = ev.from_status .. " -> " .. ev.to_status
			elseif ev.to_status then
				tr = "-> " .. ev.to_status
			else
				tr = ev.action
			end
			table.insert(req_events, {
				label = string.format("[%s] %s", ev.actor, tr),
				detail = ev.detail,
				value = format_ago(ev.created_at),
			})
		end
	end
	if #req_events > 0 then
		table.insert(sections, ui.section(t("queue.kv_events"), {
			ui.list(req_events),
		}))
	end

	return detail_pane("right-request-" .. tostring(req.id), head_bar, sections)
end

local function main_runtime(snap: QueueSnapshot): PeerItem?
	for _, peer in (snap.peers or {}) do
		if peer.role == "main" and snap.meta and peer.branch == snap.meta.target_branch and peer.online
			and peer.session_id and peer.tern_pane and peer.member_budget ~= nil and current_worktree(snap, peer) then
			return peer
		end
	end
	return nil
end

local function build_automation(state: QueueBlockState, snap: QueueSnapshot, meta: QueueMeta): Node
	local is_main = is_in_main_worktree(state, snap)
	local ro_reason: (boolean | string) = if is_main then false else t("queue.auto_readonly_short")
	local draft = ensure_auto_draft(state, snap, meta)
	local _, diff_lines = compute_draft_patch(meta, draft, snap)
	local cur_section = state.auto_section or "policy"
	local config_events: { AuditEventItem } = snap.config_events or {}
	if #config_events == 0 and type(snap.events) == "table" then
		local filtered: { AuditEventItem } = {}
		for _, ev in snap.events do
			if ev.request_id == nil and string.sub(ev.action, 1, 7) == "config:" then
				table.insert(filtered, ev)
			end
		end
		config_events = filtered
	end

	local function note(text: string, tone: string?): Node
		return ui.node("text", { spans = { ui.span(text, tone or "muted") }, wrap = "word" })
	end
	local function row(key: string, items: { Node }): Node
		return ui.node("row", { key = key, gap = "sm", align = "center", wrap = true }, items)
	end
	local function repo_btn(text: string, action: string, selected: boolean?, variant: ButtonVariant?): Node
		return ui.button(text, {
			size = "sm",
			variant = variant,
			on = selected == true,
			busy = state.busy_op,
			disabled = ro_reason,
			actions = { click = action },
		})
	end
	local function free_btn(text: string, action: string, selected: boolean?, variant: ButtonVariant?): Node
		return ui.button(text, {
			size = "sm",
			variant = variant,
			on = selected == true,
			busy = state.busy_op,
			actions = { click = action },
		})
	end

	-- Left 6-section Navigation Sidebar
	local nav_specs = {
		{ id = "policy", label = t("queue.auto_nav_policy"), icon = "sliders" },
		{ id = "sensitive", label = t("queue.auto_nav_sensitive") .. " (" .. tostring(#draft.sensitive_rules) .. ")", icon = "shield" },
		{ id = "gate", label = t("queue.auto_nav_gate"), icon = "branch" },
		{ id = "dispatch", label = t("queue.auto_nav_dispatch"), icon = "play" },
		{ id = "migration", label = t("queue.auto_nav_migration"), icon = "file" },
		{ id = "audit", label = t("queue.auto_nav_audit") .. " (" .. tostring(#config_events) .. ")", icon = "list-checks" },
	}
	local nav_nodes: { Node } = {}
	for _, spec in nav_specs do
		local active = (cur_section == spec.id)
		table.insert(nav_nodes, ui.button(spec.label, {
			key = "nav-" .. spec.id,
			role = "omq-auto-nav-item",
			icon = spec.icon,
			variant = "quiet",
			on = active,
			mark = if active then "selected" else nil,
			actions = { click = "auto_nav=" .. spec.id },
		}))
	end
	local sidebar = ui.node("col", { key = "auto-nav", role = "omq-auto-nav", gap = "xs" }, nav_nodes)

	-- Right Section Content
	local body_nodes: { Node } = {}

	if cur_section == "policy" then
		local enabled = meta.judge_model ~= ""
		local auth_row: { Node } = {
			note(t("queue.judge"), "strong"),
			ui.badge(if enabled then t("queue.todo_auto_enabled") else t("queue.todo_auto_disabled"), if enabled then "success" else "muted"),
		}
		if state.judge_candidate then
			table.insert(auth_row, note(state.judge_candidate, "accent mono"))
			table.insert(auth_row, repo_btn(t("queue.judge_confirm"), "judge=enable", false, "primary"))
			table.insert(auth_row, free_btn(t("queue.btn_cancel_member"), "judge=cancel", false, "quiet"))
		else
			table.insert(auth_row, repo_btn(if enabled then t("queue.judge_change") else t("queue.judge_preview"), "judge=preview"))
			if enabled then
				table.insert(auth_row, repo_btn(t("queue.judge_off"), "judge=disable", false, "danger"))
			end
		end
		local model_display = if enabled then meta.judge_model else t("queue.auto_policy_model_unset")
		table.insert(body_nodes, ui.card(t("queue.auto_policy_card_auth"), {
			row("judge-auth", auth_row),
			ui.kv({
				{ t("queue.auto_policy_model"), ui.span(model_display, if enabled then "mono accent" else "muted") },
				{ t("queue.auto_gate_target"), ui.span(draft.target_branch, "mono") },
			}),
			note(t("queue.judge_disclosure"), if state.judge_candidate then "warning" else "muted"),
		}, { icon = "check" }))

		local is_tiered = (draft.judge_policy == "tiered")
		local mode_row_items: { Node } = {
			note(t("queue.auto_policy_mode"), "strong"),
			repo_btn(t("queue.auto_policy_strict"), "draft_policy=strict", not is_tiered),
			repo_btn(t("queue.auto_policy_tiered"), "draft_policy=tiered", is_tiered),
		}
		if is_tiered then
			table.insert(mode_row_items, repo_btn(t("queue.auto_thr_reset_btn"), "draft_thr_reset", false, "quiet"))
		end
		local mode_nodes: { Node } = {
			row("policy-mode", mode_row_items),
			note(if is_tiered then t("queue.auto_policy_tiered_hint") else t("queue.auto_policy_strict_hint")),
		}

		local function threshold_block(dim: string, label: string, custom_pct: number, def_pct: number): Node
			local eff_pct = if is_tiered then custom_pct else 95
			local header_right: { Node } = {
				ui.badge(tostring(eff_pct) .. "%", if is_tiered then "accent" else "muted"),
				note(t("queue.auto_thr_default_ref", { pct = tostring(def_pct) }), "muted"),
			}
			if not is_tiered then
				table.insert(header_right, ui.badge(t("queue.auto_thr_locked"), "muted"))
			end
			local col_items: { Node } = {
				ui.node("row", { justify = "between", align = "center", gap = "sm", wrap = true }, {
					note(label, "strong"),
					ui.node("row", { gap = "xs", align = "center", wrap = true }, header_right),
				}),
				ui.node("progress", {
					value = math.clamp(eff_pct / 100, 0, 1),
					tone = if is_tiered then "accent" else "muted",
					grow = 1,
				}),
			}
			if is_tiered then
				table.insert(col_items, row("thr-ctl-" .. dim, {
					repo_btn("-5%", "draft_thr=" .. dim .. ":-5"),
					repo_btn("-1%", "draft_thr=" .. dim .. ":-1"),
					repo_btn(t("queue.auto_thr_custom") .. " (" .. tostring(custom_pct) .. "%)", "draft_thr_prompt=" .. dim),
					repo_btn("+1%", "draft_thr=" .. dim .. ":+1"),
					repo_btn("+5%", "draft_thr=" .. dim .. ":+5"),
				}))
			end
			return ui.node("col", { key = "thr-" .. dim, role = "omq-thr-row", gap = "xs" }, col_items)
		end

		table.insert(mode_nodes, threshold_block("review", t("queue.auto_thr_review"), draft.judge_review_pct, 85))
		table.insert(mode_nodes, threshold_block("tests", t("queue.auto_thr_tests"), draft.judge_tests_pct, 80))
		table.insert(mode_nodes, threshold_block("sensitive", t("queue.auto_thr_sensitive"), draft.judge_sensitive_pct, 85))
		table.insert(mode_nodes, note(t("queue.auto_thr_meaning"), "muted"))
		table.insert(body_nodes, ui.card(t("queue.auto_policy_mode_title"), mode_nodes, { icon = "sliders" }))

		table.insert(body_nodes, ui.card(t("queue.auto_hard_veto_title"), {
			note(t("queue.auto_hard_veto_desc"), "warning"),
		}, { icon = "warn", tone = "warning", role = "omq-auto-callout" }))

	elseif cur_section == "sensitive" then
		local search_q = trim_str(state.auto_sens_search or "")
		local src_filter = state.auto_sens_source or "all"
		local search_label = if search_q ~= ""
			then t("queue.auto_sens_btn_search", { query = search_q })
			else t("queue.auto_sens_btn_search_empty")

		local sens_acts: { Node } = {
			ui.badge(t("queue.auto_sens_count", { count = tostring(#draft.sensitive_rules) }), "info"),
			repo_btn(t("queue.auto_sens_btn_add"), "auto_glob_add", false, "primary"),
			repo_btn(t("queue.auto_sens_btn_batch"), "auto_glob_batch"),
			free_btn(t("queue.auto_sens_btn_copy"), "auto_glob_copy"),
			repo_btn(t("queue.auto_sens_btn_reset"), "auto_glob_reset", false, "quiet"),
		}
		local filter_row: { Node } = {
			free_btn(search_label, "auto_sens_search", search_q ~= ""),
			free_btn(t("queue.auto_sens_filter_all"), "auto_sens_source=all", src_filter == "all"),
			free_btn(t("queue.auto_sens_filter_default"), "auto_sens_source=default", src_filter == "default"),
			free_btn(t("queue.auto_sens_filter_custom"), "auto_sens_source=custom", src_filter == "custom"),
			free_btn(t("queue.auto_sens_filter_imported"), "auto_sens_source=imported", src_filter == "imported"),
		}
		if search_q ~= "" then
			table.insert(filter_row, free_btn(t("queue.auto_sens_btn_search_clear"), "auto_sens_search_clear", false, "quiet"))
		end

		local rule_nodes: { Node } = {
			row("sens-acts", sens_acts),
			row("sens-filters", filter_row),
		}

		local bp = state.auto_batch_preview
		if bp ~= nil then
			local conflict_lbl = if bp.conflict_resolution == "incoming"
				then t("queue.auto_sens_conflict_incoming")
				else t("queue.auto_sens_conflict_keep")
			local bp_children: { Node } = {
				note(t("queue.auto_sens_batch_counts", {
					added = tostring(bp.added),
					duplicate = tostring(bp.duplicate),
					modified = tostring(bp.modified),
					removed = tostring(bp.removed),
					invalid = tostring(bp.invalid),
				}), "strong"),
			}
			if #bp.conflicts > 0 then
				table.insert(bp_children, note(t("queue.auto_confirm_conflicts_head", { count = tostring(#bp.conflicts) }) .. ": " .. table.concat(bp.conflicts, ", "), "warning"))
				table.insert(bp_children, repo_btn(conflict_lbl, "auto_batch_toggle_conflict", bp.conflict_resolution == "incoming"))
			end
			table.insert(bp_children, row("bp-acts", {
				repo_btn(t("queue.auto_sens_batch_apply"), "auto_batch_apply", false, "primary"),
				free_btn(t("queue.auto_confirm_cancel"), "auto_batch_cancel", false, "quiet"),
			}))
			table.insert(rule_nodes, ui.card(t("queue.auto_sens_batch_preview_title"), bp_children, { icon = "list-checks", tone = "info" }))
		end

		local function source_label(src: string): (string, string)
			if src == "default" then
				return t("queue.auto_sens_filter_default"), "muted"
			elseif src == "imported" then
				return t("queue.auto_sens_filter_imported"), "info"
			end
			return t("queue.auto_sens_filter_custom"), "accent"
		end

		if #draft.sensitive_rules == 0 then
			table.insert(rule_nodes, note(t("queue.auto_sens_empty"), "warning"))
		else
			local low_q = string.lower(search_q)
			for i, r in draft.sensitive_rules do
				if src_filter ~= "all" and r.source ~= src_filter then
					continue
				end
				if low_q ~= "" then
					local hay = string.lower(r.pattern .. " " .. r.name .. " " .. r.description)
					if string.find(hay, low_q, 1, true) == nil then
						continue
					end
				end
				local slabel, stone = source_label(r.source)
				local expanded = (state.auto_sens_expanded == r.pattern)
				local title_name = if r.name ~= "" then r.name else t("queue.auto_sens_unnamed")
				local left_spans: { Span } = {
					ui.span(tostring(i) .. ". ", "muted"),
					ui.span(r.pattern, "mono strong"),
					ui.span("  " .. title_name, if r.name ~= "" then "info" else "muted"),
				}
				local r_row_items: { Node } = {
					ui.node("row", { gap = "xs", align = "center", wrap = true }, {
						ui.node("text", { spans = left_spans, wrap = "word" }),
						ui.badge(slabel, stone),
					}),
					ui.node("row", { gap = "xs", align = "center" }, {
						free_btn(if expanded then t("queue.auto_sens_btn_hide") else t("queue.auto_sens_btn_view"), "auto_sens_toggle_desc=" .. tostring(i), expanded, "quiet"),
						repo_btn(t("queue.auto_sens_btn_edit"), "auto_glob_edit=" .. tostring(i)),
						repo_btn(t("queue.auto_sens_btn_delete"), "auto_glob_del=" .. tostring(i), false, "danger"),
					}),
				}
				local r_col: { Node } = {
					ui.node("row", { justify = "between", align = "center", gap = "sm", wrap = true }, r_row_items),
				}
				if expanded then
					table.insert(r_col, note(if r.description ~= "" then r.description else t("queue.auto_sens_no_desc"), "muted"))
				end
				table.insert(rule_nodes, ui.node("col", { key = "glob-row-" .. tostring(i), role = "omq-glob-row", gap = "xs" }, r_col))
			end
		end

		table.insert(body_nodes, ui.card(t("queue.auto_sens_title"), rule_nodes, { icon = "shield" }))

		-- Bottom Panel: Path Match Testing + Active MR Comparison
		local use_draft_test = (state.auto_test_use_draft ~= false)
		local sel_req = find_selected_request(state)
		local test_controls: { Node } = {
			free_btn(t("queue.auto_sens_test_mode_draft"), "auto_sens_test_mode=draft", use_draft_test),
			free_btn(t("queue.auto_sens_test_mode_saved"), "auto_sens_test_mode=saved", not use_draft_test),
			free_btn(t("queue.auto_sens_btn_test"), "auto_sensitive_test", false, "primary"),
		}
		if sel_req and #(sel_req.changed_files or {}) > 0 then
			table.insert(test_controls, free_btn(t("queue.auto_sens_test_mr_btn") .. " (#MR" .. tostring(sel_req.id) .. ")", "auto_sensitive_test_mr"))
		end
		if state.auto_sensitive_test then
			table.insert(test_controls, free_btn(t("queue.auto_sens_test_clear"), "auto_sens_test_clear", false, "quiet"))
		end

		local test_children: { Node } = {
			row("sens-test-ctl", test_controls),
			note(t("queue.auto_sens_test_readonly_note"), "muted"),
		}
		local stest = state.auto_sensitive_test
		if stest then
			local mode_badge = if stest.mode == "draft"
				then ui.badge(t("queue.auto_sens_test_mode_draft"), "accent")
				else ui.badge(t("queue.auto_sens_test_mode_saved"), "info")
			table.insert(test_children, row("sens-test-meta", {
				mode_badge,
				ui.badge(t("queue.auto_sens_test_threshold", { pct = tostring(stest.threshold_pct) }), "muted"),
				note(t("queue.auto_sens_test_query", { paths = stest.query }), "mono muted"),
			}))
			if #stest.matches > 0 then
				table.insert(test_children, note(t("queue.auto_sens_test_hit", { count = tostring(#stest.matches) }), "warning"))
				local hit_items: { Item } = {}
				for _, m in stest.matches do
					local detail_parts: { string } = {}
					if type(m.rule_details) == "table" and #m.rule_details > 0 then
						for _, d in m.rule_details do
							local dtxt = d.pattern
							if d.name ~= "" then
								dtxt ..= " (" .. d.name .. ")"
							end
							if d.description ~= "" then
								dtxt ..= " — " .. d.description
							end
							table.insert(detail_parts, dtxt)
						end
					else
						for _, rp in (m.rules or {}) do
							table.insert(detail_parts, rp)
						end
					end
					table.insert(hit_items, {
						icon = "shield-alert",
						label = m.file,
						detail = table.concat(detail_parts, "; "),
						tone = "warning",
					})
				end
				table.insert(test_children, ui.list(hit_items))
			else
				table.insert(test_children, note(t("queue.auto_sens_test_none"), "success"))
			end
		end
		table.insert(body_nodes, ui.card(t("queue.auto_sens_test_title"), test_children, { icon = "file" }))

		-- Active MR Historical Snapshot Comparison
		if sel_req then
			local mr_matches = (if sel_req.review_detail and sel_req.review_detail.sensitive_matches then sel_req.review_detail.sensitive_matches else nil)
				or sel_req.sensitive_matches
			local mr_hits = sel_req.sensitive_hits or {}
			if (mr_matches and #mr_matches > 0) or #mr_hits > 0 then
				local items: { Item } = {}
				if mr_matches and #mr_matches > 0 then
					for _, m in mr_matches do
						table.insert(items, { icon = "shield-alert", label = m.file, detail = table.concat(m.rules or {}, ", "), tone = "error" })
					end
				else
					for _, h in mr_hits do
						table.insert(items, { icon = "shield-alert", label = h, tone = "error" })
					end
				end
				table.insert(body_nodes, ui.card(t("queue.auto_sens_active_req", { id = tostring(sel_req.id), branch = sel_req.source_branch }), {
					ui.badge(t("queue.auto_sens_test_mode_snapshot"), "muted"),
					ui.list(items),
				}, { icon = "shield-alert", tone = "warning" }))
			else
				table.insert(body_nodes, note(t("queue.auto_sens_active_none", { id = tostring(sel_req.id) }), "muted"))
			end
		end

	elseif cur_section == "gate" then
		local gate_nodes: { Node } = {
			row("gate-target", {
				note(t("queue.auto_gate_target"), "strong"),
				ui.node("text", { spans = { ui.span(draft.target_branch, "mono accent") } }),
				repo_btn(t("queue.auto_btn_edit"), "auto_target_branch"),
			}),
			row("gate-verify-head", {
				note(t("queue.auto_gate_verify"), "strong"),
				repo_btn(t("queue.auto_btn_edit"), "auto_verify_cmd"),
			}),
			if draft.verify_cmd ~= ""
				then ui.code(draft.verify_cmd, "text")
				else note(t("widget.card_verify_unset"), "muted"),
		}
		if draft.judge_policy == "tiered" and draft.verify_cmd == "" then
			table.insert(gate_nodes, ui.card(t("queue.auto_gate_verify"), {
				note(t("queue.auto_gate_verify_tiered_warn"), "warning"),
			}, { icon = "warn", tone = "warning", role = "omq-auto-callout" }))
		end

		local round_btns: { Node } = { note(t("queue.auto_gate_rounds"), "strong") }
		for _, rnum in { 1, 2, 3, 5 } do
			table.insert(round_btns, repo_btn(tostring(rnum), "draft_max_rounds=" .. tostring(rnum), draft.max_rounds == rnum))
		end
		table.insert(round_btns, repo_btn(t("queue.auto_thr_custom") .. " (" .. tostring(draft.max_rounds) .. ")", "auto_max_rounds"))
		table.insert(gate_nodes, row("gate-rounds", round_btns))

		table.insert(gate_nodes, row("gate-strat", {
			note(t("queue.auto_gate_strategy"), "strong"),
			repo_btn("ff-first", "draft_merge_strategy=ff-first", draft.merge_strategy == "ff-first"),
			repo_btn("no-ff", "draft_merge_strategy=no-ff", draft.merge_strategy == "no-ff"),
			repo_btn("ff-only", "draft_merge_strategy=ff-only", draft.merge_strategy == "ff-only"),
		}))
		table.insert(gate_nodes, note(t("queue.auto_gate_strategy_hint"), "muted"))

		table.insert(gate_nodes, row("gate-rpol", {
			note(t("queue.auto_gate_round_policy"), "strong"),
			repo_btn(t("queue.auto_gate_policy_legacy"), "draft_round_policy=legacy", draft.round_policy ~= "categorized"),
			repo_btn(t("queue.auto_gate_policy_categorized"), "draft_round_policy=categorized", draft.round_policy == "categorized"),
		}))
		table.insert(gate_nodes, row("gate-prerev", {
			note(t("queue.auto_gate_pre_review"), "strong"),
			repo_btn(t("queue.todo_auto_enabled"), "draft_pre_review=on", draft.pre_review_enabled),
			repo_btn(t("queue.todo_auto_disabled"), "draft_pre_review=off", not draft.pre_review_enabled),
			note(t("queue.auto_gate_pre_required"), "strong"),
			repo_btn(t("queue.todo_auto_enabled"), "draft_pre_required=on", draft.pre_review_required),
			repo_btn(t("queue.todo_auto_disabled"), "draft_pre_required=off", not draft.pre_review_required),
		}))

		table.insert(body_nodes, ui.card(t("queue.auto_gate_title"), gate_nodes, { icon = "branch" }))

	elseif cur_section == "dispatch" then
		local auto_on = draft.todo_auto_dispatch
		local agy = draft.member_agent == "agy"
		local peer = main_runtime(snap)
		local budget_nodes: { Node } = { note(t("queue.member_budget"), "strong") }
		if peer then
			for _, count in { 0, 1, 2, 4, 8 } do
				table.insert(budget_nodes, free_btn(tostring(count), "member_budget=" .. tostring(count), peer.member_budget == count))
			end
			table.insert(budget_nodes, note(t("queue.budget_left", { count = tostring(peer.member_budget) }), "accent"))
		else
			table.insert(budget_nodes, note(t("queue.budget_offline"), "warning"))
		end

		table.insert(body_nodes, ui.section(t("queue.automation_repo"), {
			row("dispatch-auto", {
				note(t("queue.dispatch"), "strong"),
				repo_btn(t("queue.btn_auto_on"), "draft_todo_auto=on", auto_on),
				repo_btn(t("queue.btn_auto_off"), "draft_todo_auto=off", not auto_on),
				repo_btn(t("queue.cooldown", { seconds = tostring(draft.todo_cooldown_sec) }), "auto_cooldown"),
			}),
			note(if meta.paused then t("queue.automation_paused") else t("queue.dispatch_hint"), if meta.paused then "warning" else "muted"),
			row("dispatch-prog", {
				note(t("queue.member_default"), "strong"),
				repo_btn("OMP", "draft_member_agent=omp", not agy),
				repo_btn("agy", "draft_member_agent=agy", agy),
			}),
			note(t("queue.agy_permissions"), if agy then "warning" else "muted"),
			row("dispatch-fast", {
				note(t("queue.member_fast"), "strong"),
				repo_btn(t("queue.fast_on"), "draft_member_fast=on", draft.member_fast == "on"),
				repo_btn(t("queue.fast_off"), "draft_member_fast=off", draft.member_fast == "off"),
			}),
			note(t("queue.fast_hint")),
			row("dispatch-wd", {
				note(t("queue.auto_disp_watchdog"), "strong"),
				repo_btn(t("queue.todo_auto_enabled"), "draft_watchdog=on", draft.watchdog_enabled),
				repo_btn(t("queue.todo_auto_disabled"), "draft_watchdog=off", not draft.watchdog_enabled),
			}),
			row("dispatch-res", {
				note(t("queue.auto_disp_build_slots"), "strong"),
				repo_btn("1", "draft_build_slots=1", draft.resource_build_slots == 1),
				repo_btn("2", "draft_build_slots=2", draft.resource_build_slots == 2),
				repo_btn("4", "draft_build_slots=4", draft.resource_build_slots == 4),
				note(t("queue.auto_disp_reg_excl"), "strong"),
				repo_btn(t("queue.todo_auto_enabled"), "draft_reg_excl=on", draft.resource_regression_exclusive),
				repo_btn(t("queue.todo_auto_disabled"), "draft_reg_excl=off", not draft.resource_regression_exclusive),
			}),
		}))
		table.insert(body_nodes, ui.section(t("queue.automation_session"), {
			row("dispatch-budget", budget_nodes),
			note(t("queue.budget_hint")),
		}))

	elseif cur_section == "migration" then
		local cver = if type(meta.config_version) == "number" then math.floor(meta.config_version) else 1
		table.insert(body_nodes, ui.card(t("queue.auto_mig_scope_title"), {
			ui.kv({
				{ t("queue.auto_mig_repo_root"), ui.span(snap.toplevel or state.cwd, "mono") },
				{ t("queue.auto_mig_storage"), ui.span(snap.db_path or ".git/omp-merge-queue/queue.sqlite", "mono") },
				{ t("queue.auto_mig_version"), ui.span("v" .. tostring(cver), "mono accent") },
			}),
			note(t("queue.auto_mig_scope_hint"), "muted"),
		}, { icon = "info" }))

		local exp_children: { Node } = {
			row("mig-exp-acts", {
				free_btn(t("queue.auto_mig_btn_refresh"), "auto_export_refresh"),
				free_btn(t("queue.auto_mig_btn_copy"), "auto_export_copy", false, "primary"),
			}),
			note(t("queue.auto_mig_export_hint"), "muted"),
		}
		if state.auto_export_loading then
			table.insert(exp_children, ui.progress(nil, t("queue.auto_mig_loading")))
		elseif type(state.auto_export_json) == "string" and state.auto_export_json ~= "" then
			table.insert(exp_children, ui.code(state.auto_export_json, "json"))
		else
			table.insert(exp_children, ui.progress(nil, t("queue.auto_mig_loading")))
		end
		table.insert(body_nodes, ui.card(t("queue.auto_mig_export_title"), exp_children, { icon = "file" }))

		table.insert(body_nodes, ui.card(t("queue.auto_mig_import_title"), {
			row("mig-imp-acts", {
				repo_btn(t("queue.auto_mig_btn_import_merge"), "auto_import_merge", false, "primary"),
				repo_btn(t("queue.auto_mig_btn_import_overwrite"), "auto_import_overwrite", false, "danger"),
			}),
			note(t("queue.auto_mig_import_hint"), "muted"),
		}, { icon = "sliders" }))

	elseif cur_section == "audit" then
		local stats = snap.stats
		if type(stats) == "table" and type(stats.overall) == "table" then
			local ov = stats.overall
			local rq = if type(stats.review_quality) == "table" then stats.review_quality else {}
			local rr = if type(stats.rework_reasons) == "table" then stats.rework_reasons else {}
			local function fmt_pct(v: any): string
				if type(v) == "number" then
					return string.format("%.1f%%", v * 100)
				end
				return "-"
			end
			local function fmt_num(v: any): string
				if type(v) == "number" then
					return string.format("%.2f", v)
				end
				return "0"
			end
			table.insert(body_nodes, ui.card(t("queue.stats_card_title"), {
				note(t("queue.stats_overall_fmt", {
					merged = tostring(ov.completed_tasks or 0),
					prerev = tostring(rq.pre_review_runs or 0),
					avg_rev = fmt_num(ov.avg_formal_review_rounds),
					avg_rw = fmt_num(ov.avg_dev_rework_rounds),
				}), "strong"),
				note(t("queue.stats_rates_fmt", {
					first_pass = fmt_pct(ov.first_pass_approval_rate),
					human_rate = fmt_pct(ov.human_intervention_rate),
					gate_fail = fmt_pct(ov.main_gate_failure_rate),
				}), "info"),
				note(t("queue.stats_reasons_fmt", {
					unres = tostring(rr.UNRESOLVED or 0),
					reg = tostring(rr.REGRESSION or 0),
					missed = tostring(rr.REVIEW_MISSED or 0),
					base = tostring(rr.BASE_CHANGED or 0),
					ev = tostring(rr.EVIDENCE_MISSING or 0),
					sec = tostring(rr.SAFETY_BLOCK or 0),
					unk = tostring(rr.UNKNOWN or 0),
				}), "muted"),
			}, { icon = "list-checks", tone = "info" }))
		end
		local audit_nodes: { Node } = {}
		if #config_events == 0 then
			table.insert(audit_nodes, note(t("queue.auto_audit_empty"), "muted"))
		else
			local items: { Item } = {}
			for _, ev in config_events do
				local detail_txt = ev.detail or ""
				local ok_j, parsed = pcall(tern.json.decode, detail_txt)
				if ok_j and type(parsed) == "table" then
					local parts: { string } = {}
					if type(parsed.actor_type) == "string" and parsed.actor_type ~= "" then
						table.insert(parts, parsed.actor_type)
					end
					if type(parsed.source) == "string" and parsed.source ~= "" then
						table.insert(parts, parsed.source)
					end
					if type(parsed.config_version) == "number" then
						table.insert(parts, "v" .. tostring(math.floor(parsed.config_version)))
					end
					if type(parsed.changes) == "table" then
						local ck: { string } = {}
						for k, _ in parsed.changes do
							table.insert(ck, tostring(k))
						end
						table.sort(ck)
						if #ck > 0 then
							table.insert(parts, table.concat(ck, ", "))
						end
					end
					if type(parsed.reason) == "string" and parsed.reason ~= "" then
						table.insert(parts, parsed.reason)
					end
					if #parts > 0 then
						detail_txt = table.concat(parts, " · ")
					end
				end
				table.insert(items, {
					icon = "list-checks",
					label = string.format("[%s] %s", ev.actor, ev.action),
					detail = detail_txt,
					value = format_ago(ev.created_at),
				})
			end
			table.insert(audit_nodes, ui.list(items))
		end
		table.insert(body_nodes, ui.card(t("queue.auto_audit_title"), audit_nodes, { icon = "list-checks" }))
	end

	local content_pane = ui.node("scroll", { key = "auto-content", role = "omq-auto-content", grow = 1 }, {
		ui.node("col", { key = "auto-body", role = "omq-auto-body", gap = "md" }, body_nodes),
	})

	local wrap_children: { Node } = {}
	if not is_main then
		table.insert(wrap_children, ui.node("col", { key = "auto-ro", role = "omq-auto-readonly", gap = "xs" }, {
			ui.card(t("queue.auto_readonly_title"), {
				note(t("queue.auto_readonly_desc", { branch = meta.target_branch }), "warning"),
			}, { icon = "warn", tone = "warning" }),
		}))
	end

	table.insert(wrap_children, ui.node("row", { key = "auto-shell", role = "omq-auto-shell", grow = 1, align = "stretch" }, {
		sidebar,
		content_pane,
	}))

	-- Draft Diff Preview Panel (toggled from footer)
	if state.auto_show_diff and #diff_lines > 0 then
		local d_items: { Item } = {}
		for _, dl in diff_lines do
			table.insert(d_items, { icon = "sliders", label = dl, tone = "info" })
		end
		table.insert(wrap_children, ui.node("col", { key = "auto-diff-panel", role = "omq-auto-confirm", gap = "xs" }, {
			ui.card(t("queue.auto_draft_diff_title"), { ui.list(d_items) }, { icon = "list-checks", tone = "info" }),
		}))
	end

	-- Confirmation Panel (Weakening Save / Reset / Import Dry-run)
	local pending = state.auto_pending_confirm
	if pending ~= nil then
		local c_title = if pending.kind == "import"
			then t("queue.auto_confirm_import_title", { mode = pending.import_mode or "merge" })
			elseif pending.kind == "reset" then t("queue.auto_confirm_reset_title")
			else t("queue.auto_confirm_save_title")
		local c_nodes: { Node } = {}
		if #pending.diff_lines > 0 then
			table.insert(c_nodes, note(t("queue.auto_confirm_diff_head"), "strong"))
			local items: { Item } = {}
			for _, l in pending.diff_lines do
				table.insert(items, { icon = "sliders", label = l })
			end
			table.insert(c_nodes, ui.list(items))
		end
		if #pending.weakening_reasons > 0 then
			table.insert(c_nodes, note(t("queue.auto_confirm_weaken_head"), "strong error"))
			local witems: { Item } = {}
			for _, w in pending.weakening_reasons do
				table.insert(witems, { icon = "warn", label = w, tone = "error" })
			end
			table.insert(c_nodes, ui.list(witems))
		end
		if pending.suggested_judge_model and pending.suggested_judge_model ~= "" then
			table.insert(c_nodes, note(t("queue.auto_confirm_suggested_model", { model = pending.suggested_judge_model }), "info"))
		end
		if pending.conflicts and #pending.conflicts > 0 then
			local clbl = if pending.conflict_resolution == "incoming"
				then t("queue.auto_sens_conflict_incoming")
				else t("queue.auto_sens_conflict_keep")
			table.insert(c_nodes, note(t("queue.auto_confirm_conflicts_head", { count = tostring(#pending.conflicts) }) .. ": " .. table.concat(pending.conflicts, ", "), "warning"))
			table.insert(c_nodes, repo_btn(clbl, "auto_confirm_toggle_conflict", pending.conflict_resolution == "incoming"))
		end
		if pending.verify_cmd_pending and pending.verify_cmd_pending ~= "" then
			local vlbl = if pending.accept_verify_cmd == true
				then t("queue.auto_confirm_verify_on", { cmd = pending.verify_cmd_pending })
				else t("queue.auto_confirm_verify_off", { cmd = pending.verify_cmd_pending })
			table.insert(c_nodes, repo_btn(vlbl, "auto_confirm_toggle_verify", pending.accept_verify_cmd == true))
		end
		if #pending.diagnostics > 0 then
			table.insert(c_nodes, note(t("queue.auto_confirm_diag_head"), "strong muted"))
			for _, d in pending.diagnostics do
				table.insert(c_nodes, note("• " .. d, "muted"))
			end
		end
		local apply_variant: ButtonVariant = if #pending.weakening_reasons > 0 then "danger" else "primary"
		table.insert(c_nodes, row("confirm-acts", {
			repo_btn(t("queue.auto_confirm_apply"), "auto_confirm_apply", false, apply_variant),
			free_btn(t("queue.auto_confirm_cancel"), "auto_confirm_cancel", false, "quiet"),
		}))
		table.insert(wrap_children, ui.node("col", { key = "auto-confirm", role = "omq-auto-confirm", gap = "xs" }, {
			ui.card(c_title, c_nodes, { icon = "warn", tone = if #pending.weakening_reasons > 0 then "warning" else "info" }),
		}))
	end

	-- Bottom Unified Action Footer
	local footer_left: { Node } = {
		repo_btn(t("queue.auto_btn_reset_defaults"), "auto_reset_defaults", false, "quiet"),
	}
	if #diff_lines > 0 then
		table.insert(footer_left, ui.badge(t("queue.auto_draft_dirty", { count = tostring(#diff_lines) }), "warning"))
		table.insert(footer_left, free_btn(
			if state.auto_show_diff then t("queue.auto_btn_hide_diff") else t("queue.auto_btn_view_diff", { count = tostring(#diff_lines) }),
			"auto_toggle_diff",
			state.auto_show_diff == true,
			"quiet"
		))
	else
		table.insert(footer_left, ui.badge(t("queue.auto_draft_clean"), "muted"))
	end

	local save_disabled: (boolean | string) = if not is_main
		then t("queue.auto_readonly_short")
		elseif #diff_lines == 0 then true
		else false
	local footer_right: { Node } = {
		free_btn(t("queue.auto_btn_cancel"), "auto_cancel", false, "default"),
		ui.button(t("queue.auto_btn_save"), {
			size = "sm",
			variant = "primary",
			busy = state.busy_op,
			disabled = save_disabled,
			actions = { click = "auto_save" },
		}),
	}
	table.insert(wrap_children, ui.node("row", { key = "auto-footer", role = "omq-auto-footer", justify = "between", align = "center", gap = "sm", wrap = true }, {
		ui.node("row", { key = "af-left", gap = "xs", align = "center", wrap = true }, footer_left),
		ui.node("row", { key = "af-right", gap = "xs", align = "center", wrap = true }, footer_right),
	}))

	return ui.node("col", { key = "automation", role = "omq-auto-wrap", grow = 1 }, wrap_children)
end

local function build_dock(state: QueueBlockState): Node
	local hints: { Node } = {}
	local function hint(key: string, label: string, priority: number)
		table.insert(hints, ui.node("seg", {
			spans = { ui.span(key, "key"), " " .. label }, priority = priority,
		}))
	end
	if state.automation then
		hint("Esc", t("queue.automation_back"), 10)
	elseif state.snap and state.snap.initialized then
		hint("t", t("queue.automation"), 2)
		hint("1-4", t("queue.hint_tab"), 10)
		hint("j/k", t("queue.hint_nav"), 10)
		local todo = if state.tab == "todo" then find_selected_todo(state) else nil
		local task = if todo then todo.task else nil
		local assigned = task and task.assigned_worktree ~= ""
		if state.tab ~= "todo" or assigned then
			hint("Enter", t("queue.hint_focus"), 7)
		end
		if state.tab ~= "todo" or (task and (task.merge_request or (not task.merge_request_id and assigned))) then
			hint("d", t("queue.hint_diff"), 6)
		end
		if state.tab == "todo" then
			if todo and todo.lane == "pending" then
				hint("g", t("queue.hint_todo_assign"), 8)
			end
			hint("n", t("queue.hint_todo_add"), 4)
		elseif state.tab == "peers" then
			local peer = find_peer(state.snap, state.selected_peer_key)
			if peer and not resuming[peer.worktree_key] and can_resume_peer(state.snap, peer) then
				hint("s", t("queue.btn_resume_peer"), 8)
			end
			if peer and can_force_unbind_offline(state.snap, peer) then
				hint("b", t("queue.btn_force_unbind_offline"), 7)
			elseif peer and can_manage_member(state.snap, peer) then
				local picker = state.member_picker
				hint("b", if picker and picker_matches(picker, state.snap, peer) then t("queue.btn_cancel_member")
					elseif peer.session_id then t("queue.btn_leave_peer") else t("queue.btn_bind_peer"), 8)
			end
		else
			hint("a/x", t("queue.hint_approve"), 5)
			hint("u", t("queue.hint_requeue"), 3)
			hint("w", t("queue.hint_extend"), 3)
			hint("y", t("queue.hint_safety_return"), 2)
			hint("e", t("queue.hint_supplement"), 2)
			hint("p", t("queue.hint_pause"), 2)
		end
	end
	hint("r", t("queue.hint_refresh"), 5)
	hint("q", t("queue.hint_close"), 9)
	return ui.col({ ui.node("status", { key = "dock", transparent = true }, hints) })
end

local function move_selection(state: QueueBlockState, delta: number): boolean
	local snap = state.snap
	if not snap or not snap.initialized then
		return false
	end
	if state.tab == "todo" then
		local entries = state.board.entries
		if #entries == 0 then
			return false
		end
		local idx = 1
		for i, entry in entries do
			if entry.key == state.selected_todo_key then
				idx = i
				break
			end
		end
		local next_idx = math.clamp(idx + delta, 1, #entries)
		if entries[next_idx].key == state.selected_todo_key then
			return false
		end
		state.selected_todo_key = entries[next_idx].key
		return true
	end
	if state.tab == "peers" then
		local peers = snap.peers or {}
		if #peers == 0 then
			return false
		end
		local idx = 1
		for i, p in peers do
			if p.worktree_key == state.selected_peer_key then
				idx = i
				break
			end
		end
		local next_idx = math.clamp(idx + delta, 1, #peers)
		if peers[next_idx].worktree_key == state.selected_peer_key then
			return false
		end
		state.member_picker = nil
		state.more_peer_key = nil
		state.selected_peer_key = peers[next_idx].worktree_key
		return true
	end

	local list = filtered_requests(snap, state.tab)
	if #list == 0 then
		return false
	end
	local idx = 1
	for i, r in list do
		if r.id == state.selected_id then
			idx = i
			break
		end
	end
	local next_idx = math.clamp(idx + delta, 1, #list)
	if list[next_idx].id == state.selected_id then
		return false
	end
	state.selected_id = list[next_idx].id
	return true
end

local function current_target_worktree(state: QueueBlockState): string?
	local snap = state.snap
	if not snap then
		return nil
	end
	if state.tab == "todo" then
		local entry = find_selected_todo(state)
		if entry and entry.kind == "task" and entry.task and type(entry.task.assigned_worktree) == "string" and entry.task.assigned_worktree ~= "" then
			return entry.task.assigned_worktree
		end
		return nil
	end
	if state.tab == "peers" then
		local peer = find_peer(snap, state.selected_peer_key)
		return if peer then peer.worktree_path else nil
	end
	local req = find_selected_request(state)
	return if req then req.source_worktree else nil
end

local function open_href(cx: BlockCx, href: string, win: any?)
	if win ~= nil then
		cx:open(href, { window = win })
	else
		cx:open(href)
	end
end

local function ensure_main_worktree_before_prompt(state: QueueBlockState, cx: BlockCx): boolean
	if resolve_main_worktree_cwd(state) == nil then
		cx:toast("error", t("queue.toast_no_main_worktree"))
		return false
	end
	return true
end

local function build_duty_panel(state: QueueBlockState, snap: QueueSnapshot): Node?
	local ob = snap.observability
	if type(ob) ~= "table" then
		return nil
	end
	local res = if type(ob.resources) == "table" then ob.resources else {}
	local active_leases = if type(res.active_leases) == "table" then res.active_leases else {}
	local queued_leases = if type(res.queued_leases) == "table" then res.queued_leases else {}
	local collabs = if type(ob.open_collabs) == "table" then ob.open_collabs elseif type(ob.collab_requests) == "table" then ob.collab_requests else {}
	local duty_on = (ob.auto_duty_enabled == true)
	local reg_txt = if res.regression_active == true then t("queue.todo_auto_enabled") else t("queue.todo_auto_disabled")
	local why_txt = if type(ob.why_not_waking) == "string" and ob.why_not_waking ~= "" then ob.why_not_waking else "-"
	local last_txt = if type(ob.last_wake_reason) == "string" and ob.last_wake_reason ~= "" then ob.last_wake_reason else "-"
	local children: { Node } = {
		ui.node("row", { key = "duty-head", gap = "sm", align = "center", wrap = true }, {
			ui.badge(if duty_on then t("queue.duty_status_on") else t("queue.duty_status_off"), if duty_on then "success" else "muted"),
			ui.node("text", {
				spans = { ui.span(t("queue.duty_resources_fmt", {
					used = tostring(res.build_occupied or 0),
					slots = tostring(res.build_slots or 2),
					reg = reg_txt,
					queued = tostring(#queued_leases),
					verify = tostring(res.verify_needed_count or 0),
				}), "mono") },
			}),
		}),
		ui.kv({
			{ t("queue.duty_why_idle"), why_txt },
			{ t("queue.duty_last_wake"), last_txt },
		}),
	}
	local verify_leases: { any } = {}
	for _, ls in active_leases do
		if type(ls) == "table" and ls.status == "VERIFY_NEEDED" then
			table.insert(verify_leases, ls)
		end
	end
	if #verify_leases > 0 then
		table.insert(children, ui.node("text", { spans = { ui.span(t("queue.duty_verify_needed_head", { count = tostring(#verify_leases) }), "strong warning") } }))
		for _, ls in verify_leases do
			local lid = tostring(ls.id or "")
			table.insert(children, ui.node("row", { key = "vlease-" .. lid, gap = "sm", align = "center", wrap = true }, {
				ui.node("text", { spans = { ui.span("#" .. lid .. " " .. tostring(ls.branch or "") .. " (" .. tostring(ls.resource_kind or "") .. ")", "mono warning") } }),
				ui.button(t("queue.duty_btn_force_release"), { size = "sm", variant = "danger", busy = state.busy_op, actions = { click = "force_release_lease=" .. lid } }),
			}))
		end
	end
	if #collabs > 0 then
		table.insert(children, ui.node("text", { spans = { ui.span(t("queue.duty_collab_head", { count = tostring(#collabs) }), "strong info") } }))
		for i, c in collabs do
			if i > 6 then
				break
			end
			local cid = tostring(c.id or "")
			local c_acts: { Node } = {}
			if c.req_type == "recovery_proposal" and c.request_id ~= nil then
				table.insert(c_acts, ui.button(t("queue.duty_btn_confirm_prop"), {
					size = "sm", variant = "primary", busy = state.busy_op,
					actions = { click = "confirm_recovery_prop=" .. cid .. ":" .. tostring(c.request_id) },
				}))
			end
			table.insert(c_acts, ui.button(t("queue.duty_btn_close_collab"), {
				size = "sm", variant = "quiet", busy = state.busy_op,
				actions = { click = "close_collab=" .. cid },
			}))
			table.insert(children, ui.node("row", { key = "collab-" .. cid, justify = "between", align = "center", gap = "sm", wrap = true }, {
				ui.node("text", { spans = { ui.span("#" .. cid .. " [" .. tostring(c.req_type or "") .. "] " .. tostring(c.branch or "") .. " · " .. tostring(c.title or ""), "info") }, wrap = "word" }),
				ui.node("row", { gap = "xs" }, c_acts),
			}))
		end
	else
		table.insert(children, ui.node("text", { spans = { ui.span(t("queue.duty_collab_empty"), "muted") } }))
	end
	return ui.card(t("queue.duty_card_title"), children, { icon = "sliders", tone = if #verify_leases > 0 then "warning" else "info" })
end

local function trigger_requeue_req(state: QueueBlockState, cx: BlockCx): boolean
	local req = find_selected_request(state)
	if not req then
		cx:toast("warning", t("queue.toast_requeue_no_sel"))
		return true
	end
	if req.status == "MERGED" or req.status == "SUPERSEDED" then
		cx:toast("warning", t("queue.toast_requeue_terminal"))
		return true
	end
	if req.status == "MERGING" or req.status == "VERIFYING" then
		cx:toast("warning", t("queue.toast_requeue_inflight"))
		return true
	end
	if req.status == "BLOCKED_HUMAN" then
		if is_hard_safety_req(req) then
			cx:toast("warning", t("queue.toast_requeue_safety"))
			return true
		end
		if is_round_exhausted_for_requeue(state, req) then
			cx:toast("warning", t("queue.toast_requeue_exhausted"))
			return true
		end
	end
	local is_paused = if state.snap and state.snap.meta then state.snap.meta.paused else false
	local toast_msg = if is_paused
		then t("queue.toast_requeued_paused", { id = tostring(req.id) })
		else t("queue.toast_requeued", { id = tostring(req.id) })
	execute_block_op(
		state,
		{ "requeue", "--id", tostring(req.id), "--expected-head=" .. req.head_sha },
		toast_msg,
		false
	)
	return true
end

local function trigger_extend_rework(state: QueueBlockState, cx: BlockCx, win: any?): boolean
	local req = find_selected_request(state)
	if not req then
		cx:toast("warning", t("queue.toast_extend_no_sel"))
		return true
	end
	if req.status ~= "BLOCKED_HUMAN" then
		cx:toast("warning", t("queue.toast_extend_not_blocked"))
		return true
	end
	if is_safety_blocked_req(req) then
		cx:toast("warning", t("queue.toast_extend_safety"))
		return true
	end
	open_href(cx, build_prompt_op_href(state, "recover_extend", {
		cwd = state.cwd,
		id = tostring(req.id),
		head = req.head_sha,
		branch = req.source_branch,
	}), win)
	return true
end

local function trigger_safety_return(state: QueueBlockState, cx: BlockCx, win: any?): boolean
	local req = find_selected_request(state)
	if not req then
		cx:toast("warning", t("queue.toast_extend_no_sel"))
		return true
	end
	if req.status ~= "BLOCKED_HUMAN" then
		cx:toast("warning", t("queue.toast_safety_return_not_blocked"))
		return true
	end
	open_href(cx, build_prompt_op_href(state, "recover_safety_return", {
		cwd = state.cwd,
		id = tostring(req.id),
		head = req.head_sha,
		branch = req.source_branch,
	}), win)
	return true
end

local function trigger_supplement_evidence(state: QueueBlockState, cx: BlockCx): boolean
	local req = find_selected_request(state)
	if not req then
		cx:toast("warning", t("queue.toast_extend_no_sel"))
		return true
	end
	if req.status ~= "BLOCKED_HUMAN" then
		cx:toast("warning", t("queue.toast_supplement_not_blocked"))
		return true
	end
	if is_safety_blocked_req(req) then
		cx:toast("warning", t("queue.toast_supplement_safety"))
		return true
	end
	execute_block_op(
		state,
		{ "recover", "--id", tostring(req.id), "--action=supplement_evidence", "--expected-head=" .. req.head_sha },
		t("queue.toast_supplemented", { id = tostring(req.id) }),
		false
	)
	return true
end

-- List only authenticated local Tern chats from this worktree. A shell PID or tab title
-- is not an identity. The addressed extension still has to accept in SQLite.
local function members_by_tree(snap: QueueSnapshot, panes: { any }): MembersByTree
	local groups: MembersByTree = {}
	local roots: { [string]: string } = {}
	for _, wt in (snap.worktrees or {}) do
		roots[norm_key(wt.path)] = wt.key
	end
	for _, p in panes do
		if (type(p.sid) ~= "string" and type(p.omp_session_file) ~= "string") or type(p.pane) ~= "number" or type(p.cwd) ~= "string"
			or p.exited ~= nil or p.hibernated then
			continue
		end
		local sid = p.sid or string.match(p.omp_session_file, "([%x%-]+)%.jsonl$")
		if not sid or not string.match((string.gsub(sid, "^agy:", "")), UUID) then
			continue
		end
		-- A nested worktree wins over its parent, including when OMP started in a subdirectory.
		local cwd = norm_key(p.cwd)
		local key = roots[cwd]
		while not key do
			local parent = string.match(cwd, "^(.*)/[^/]+$")
			if not parent then break end
			cwd = if parent == "" then "/" else parent
			key = roots[cwd]
		end
		if key then
			local choices = groups[key] or {}
			table.insert(choices, { pane = string.format("%.0f", p.pane), session = sid, title = p.title or "OMP" })
			groups[key] = choices
		end
	end
	return groups
end

local function diagnostics_by_tree(snap: QueueSnapshot, raw_diags: any): MembersDiagByTree
	local groups: MembersDiagByTree = {}
	if type(raw_diags) ~= "table" then
		return groups
	end
	local roots: { [string]: string } = {}
	local known_keys: { [string]: boolean } = {}
	for _, wt in (snap.worktrees or {}) do
		roots[norm_key(wt.path)] = wt.key
		known_keys[wt.key] = true
	end
	for _, d in raw_diags do
		if type(d) ~= "table" or type(d.error) ~= "string" or d.error == "" then
			continue
		end
		local key: string? = if type(d.worktree_key) == "string" and known_keys[d.worktree_key] then d.worktree_key else nil
		if not key and type(d.cwd) == "string" then
			local cwd = norm_key(d.cwd)
			key = roots[cwd]
			while not key do
				local parent = string.match(cwd, "^(.*)/[^/]+$")
				if not parent then break end
				cwd = if parent == "" then "/" else parent
				key = roots[cwd]
			end
		end
		if key then
			local list = groups[key] or {}
			local pane_txt = if type(d.pane) == "number" then string.format("%.0f", d.pane) else tostring(d.pane or "?")
			table.insert(list, { pane = pane_txt, error = d.error })
			groups[key] = list
		end
	end
	return groups
end

local function inspect_members(cx: BlockCx, snap: QueueSnapshot, cb: (MembersByTree?, string?, MembersDiagByTree?) -> ())
	-- inspect exposes daemon-wide clients but only one window's panes. Start with
	-- Tern's default key (also used by headless sessions), then visit each live
	-- window once. Never decide a session is unique from a partial scan.
	local windows = { "" }
	local seen: { [string]: boolean } = { [""] = true }
	local panes: { [number]: any } = {}
	local function inspect(index: number)
		local started, reason = pcall(function()
			tern.process.run({ "tern", "inspect", "--json", "--window", windows[index] }, {
				env = { TERN_PANE = tostring(cx.pane) }, timeout_ms = 5000,
			}, function(result: ProcessResult)
				local ok, data = pcall(tern.json.decode, result.stdout or "")
				if result.status ~= 0 or not ok or type(data) ~= "table" or type(data.panes) ~= "table"
					or type(data.clients) ~= "table" then
					cb(nil, if result.stderr and result.stderr ~= "" then result.stderr else t("queue.inspect_failed"), nil)
					return
				end
				if index == 1 then
					for _, client in data.clients do
						local key = client.window
						if client.kind == "window" and type(key) == "string" and not seen[key] then
							seen[key] = true
							table.insert(windows, key)
						end
					end
				end
				for _, pane in data.panes do
					if type(pane.pane) == "number" and type(pane.omp_session_file) == "string" then
						panes[pane.pane] = pane
					end
				end
				if index < #windows then
					inspect(index + 1)
				else
					team_call({op="list"}, function(reply)
						if not reply.ok then cb(nil, reply.error, nil) return end
						for _, a in (reply.agents or {}) do
							if not panes[a.pane] then panes[a.pane] = a end
						end
						cb(members_by_tree(snap, panes), nil, diagnostics_by_tree(snap, reply.diagnostics))
					end)
				end
			end)
		end)
		if not started then cb(nil, tostring(reason), nil) end
	end
	inspect(1)
end

local function request_membership(snap: QueueSnapshot, cwd: string, peer: PeerItem, choice: MemberChoice, action: string, cb: (boolean, any, string?) -> ())
	if string.sub(choice.session, 1, 4) == "agy:" then
		team_call({op=action, pane=choice.pane, sid=choice.session, dir=peer.worktree_path, branch=peer.branch, common=snap.common_dir},
			function(reply) cb(reply.ok, reply, reply.error) end)
		return
	end
	run_write_cli(snap, cwd, {
		"panel-membership", "--action=" .. action,
		"--pane=" .. choice.pane, "--session-id=" .. choice.session,
		"--branch=" .. peer.branch, "--worktree-path=" .. peer.worktree_path,
	}, cb)
end

local function trigger_force_unbind_offline(state: QueueBlockState, clicked_key: string?, win: any?): boolean
	local snap, cx = state.snap, state.cx
	if not snap or state.tab ~= "peers" or state.busy_op or running_blocks[cx.pane] ~= state then
		return false
	end
	local peer = find_peer(snap, state.selected_peer_key)
	if not peer or not peer.session_id or not can_force_unbind_offline(snap, peer)
		or (clicked_key and clicked_key ~= peer.worktree_key) then
		return false
	end
	open_href(cx, build_prompt_op_href(state, "force_leave_peer", {
		cwd = state.cwd,
		branch = peer.branch,
		session_id = peer.session_id,
		worktree_path = peer.worktree_path,
		agent = peer.agent or "omp",
	}), win)
	return true
end

local function manage_member(state: QueueBlockState, clicked_key: string?, win: any?): boolean
	local snap, cx = state.snap, state.cx
	if not snap or state.tab ~= "peers" or state.busy_op or running_blocks[cx.pane] ~= state then
		return false
	end
	local peer = find_peer(snap, state.selected_peer_key)
	if not peer or (clicked_key and clicked_key ~= peer.worktree_key) then
		return false
	end
	if can_force_unbind_offline(snap, peer) then
		return trigger_force_unbind_offline(state, clicked_key, win)
	end
	if not can_manage_member(snap, peer) then
		return false
	end
	if state.member_picker and picker_matches(state.member_picker, snap, peer) then
		state.member_picker = nil
		return true
	end
	local picker: MemberPicker = { key = peer.worktree_key, branch = peer.branch, common = snap.common_dir or "", owner = peer.session_id }
	state.member_picker = picker
	state.more_peer_key = nil
	inspect_members(cx, snap, function(groups, err, diags)
		if running_blocks[cx.pane] ~= state or state.member_picker ~= picker then return end
		if groups then
			local choices = groups[peer.worktree_key] or {}
			if picker.owner then
				-- Never offer an unbind action on a second instance of the same session.
				for i = #choices, 1, -1 do
					local c = choices[i]
					if c.session ~= picker.owner or tonumber(c.pane) ~= peer.tern_pane then
						table.remove(choices, i)
					end
				end
			end
			picker.choices = choices
			picker.diagnostics = if diags then diags[peer.worktree_key] else nil
		else
			state.member_picker = nil
			cx:toast("error", t("queue.toast_op_failed"), err)
		end
		safe_render_block(state)
	end)
	return true
end

-- Explicit user action only. Bind a unique pane, never the first responder.
local function bind_online(state: QueueBlockState)
	local snap, cx = state.snap, state.cx
	if not snap or not snap.initialized or not snap.common_dir or state.tab ~= "peers"
		or state.busy_op or running_blocks[cx.pane] ~= state then
		return
	end
	local selected = state.selected_peer_key
	state.busy_op = true
	state.member_picker = nil
	state.more_peer_key = nil
	state.bind_report = nil
	state.bind_progress = t("queue.finding_members")
	safe_render_block(state)
	inspect_members(cx, snap, function(groups, err)
		if running_blocks[cx.pane] ~= state then return end
		local current = state.snap
		if not groups or not current or current.common_dir ~= snap.common_dir then
			state.busy_op = false
			state.bind_progress = nil
			state.bind_report = err or t("queue.inspect_failed")
			cx:toast("error", t("queue.toast_op_failed"), state.bind_report)
			safe_render_block(state)
			return
		end

		-- Two copies of the same session must not race for two different trees either.
		local seen: { [string]: number } = {}
		for _, choices in groups do
			for _, c in choices do
				seen[c.session] = (seen[c.session] or 0) + 1
			end
		end
		local targets: { PeerItem } = {}
		local manual: { string } = {}
		local first_manual: PeerItem? = nil
		local kept, missing = 0, 0
		for _, peer in (snap.peers or {}) do
			if peer.session_id then
				kept += 1
				continue
			end
			local choices = groups[peer.worktree_key]
			if not choices or not current_worktree(snap, peer) then
				missing += 1
			elseif #choices ~= 1 or seen[choices[1].session] ~= 1 then
				first_manual = first_manual or peer
				table.insert(manual, peer.branch)
			else
				table.insert(targets, peer)
			end
		end

		local finished, next_index = 0, 1
		local details: { string } = {}
		local function update()
			if finished < #targets then
				state.bind_progress = t("queue.binding_progress", { count = finished, total = #targets })
			else
				state.busy_op = false
				state.bind_progress = nil
				local report = t("queue.binding_result", {
					joined = finished - #details, kept = kept, manual = #manual, missing = missing, failed = #details,
				})
				if #manual > 0 then
					table.insert(details, t("queue.choose_manually", { branches = table.concat(manual, ", ") }))
				end
				state.bind_report = if #details == 0 then report else report .. " — " .. table.concat(details, "; ")
				cx:toast(if #details > 0 then "warning" else "success", report, table.concat(details, "\n"))
				-- Open the existing picker for ambiguities, unless the user navigated away.
				if first_manual and state.tab == "peers" and state.selected_peer_key == selected then
					state.selected_peer_key = first_manual.worktree_key
					state.member_picker = {
						key = first_manual.worktree_key, branch = first_manual.branch, common = snap.common_dir or "",
						choices = groups[first_manual.worktree_key],
					}
				end
				refresh_dir(state.cwd, nil, nil)
			end
			safe_render_block(state)
		end

		-- Bound the number of concurrent CLI processes; one slow acknowledgement
		-- must not block independent worktrees or turn a partial success into a retry.
		local function start_next()
			local peer = targets[next_index]
			if not peer then return end
			next_index += 1
			request_membership(snap, state.cwd, peer, groups[peer.worktree_key][1], "join", function(ok, _, reason)
				if running_blocks[cx.pane] ~= state then return end
				finished += 1
				if not ok then table.insert(details, peer.branch .. ": " .. (reason or t("queue.toast_op_failed"))) end
				update()
				start_next()
			end)
		end
		update()
		for _ = 1, math.min(3, #targets) do start_next() end
	end)
end

local function select_member(state: QueueBlockState, token: string)
	local snap, picker, cx = state.snap, state.member_picker, state.cx
	if not snap or not picker or state.tab ~= "peers" or state.busy_op or running_blocks[cx.pane] ~= state then
		return
	end
	local peer = find_peer(snap, state.selected_peer_key)
	if not peer or not picker_matches(picker, snap, peer) then
		return
	end
	for _, choice in (picker.choices or {}) do
		if token == choice.pane .. ":" .. choice.session then
			state.busy_op = true
			safe_render_block(state)
			request_membership(snap, state.cwd, peer, choice, if picker.owner then "leave" else "join", function(ok, _, err)
				state.busy_op = false
				state.member_picker = nil
				if running_blocks[cx.pane] == state then
					if ok then
						state.bind_report = nil
						cx:toast("success", if picker.owner then t("queue.toast_left") else t("queue.toast_joined"), peer.branch)
					else
						cx:toast("error", t("queue.toast_op_failed"), err)
					end
					safe_render_block(state)
				end
				refresh_dir(state.cwd, nil, nil)
			end)
			return
		end
	end
end

-- Only direct block actions and keys enter here. The session id guards stale clicks;
-- neither it nor a link supplies launch arguments.
local function resume_peer(state: QueueBlockState, clicked_session: string?): boolean
	local snap = state.snap
	local cx = state.cx
	if state.tab ~= "peers" or running_blocks[cx.pane] ~= state or not snap then
		return false
	end
	local peer = find_peer(snap, state.selected_peer_key)
	if not peer or not peer.session_id or (clicked_session and clicked_session ~= peer.session_id)
		or not can_resume_peer(snap, peer) then
		return false
	end
	local key = peer.worktree_key
	if resuming[key] then
		return true
	end
	resuming[key] = true
	safe_render_block(state)
	local function finish(failed: boolean, err: string?)
		resuming[key] = nil
		if running_blocks[cx.pane] == state then
			if failed then
				cx:toast("error", t("queue.toast_resume_failed"), err)
			end
			safe_render_block(state)
			refresh_dir(state.cwd, nil, nil)
		end
	end
	run_write_cli(snap, state.cwd, {
		"reserve-resume", "--session-id=" .. peer.session_id, "--branch=" .. peer.branch,
		"--worktree-path=" .. peer.worktree_path,
	}, function(ok, data, err)
		if not ok then
			finish(true, err)
			return
		end
		local current = state.snap
		local selected = if current then find_peer(current, state.selected_peer_key) else nil
		if running_blocks[cx.pane] ~= state or state.tab ~= "peers" or not current or not selected
			or current.common_dir ~= snap.common_dir or selected.worktree_key ~= key or selected.branch ~= peer.branch
			or selected.worktree_path ~= peer.worktree_path or selected.session_id ~= peer.session_id
			or not can_resume_peer(current, selected)
			or data.ok ~= true or data.session_id ~= peer.session_id or data.worktree_path ~= peer.worktree_path then
			finish(true, t("queue.toast_resume_changed"))
			return
		end
		local token = data.session_id .. ":" .. tostring(cx.pane)
		resume_tabs[token] = { cwd=data.worktree_path, sid=data.session_id, resume=true, agent=peer.agent or "omp" }
		tern.timer(5000, function() resume_tabs[token] = nil end)
		open_href(cx, "tern-omp-merge:resume_team?token=" .. url_encode(token))
		finish(false, nil)
	end)
	return true
end

local function trigger_todo_assign(state: QueueBlockState, cx: BlockCx, win: any?): boolean
	local entry = find_selected_todo(state)
	if not entry then
		return false
	end
	if entry.kind == "card" and entry.card then
		if not ensure_main_worktree_before_prompt(state, cx) then
			return true
		end
		open_href(cx, build_prompt_op_href(state, "todo_assign", {
			cwd = state.cwd,
			card_line = tostring(entry.card.line_no),
			card_fingerprint = entry.card.fingerprint,
			title = tostring(entry.card.title or ""),
		}), win)
		return true
	elseif entry.kind == "task" and entry.task and entry.task.status == "PENDING" then
		if not ensure_main_worktree_before_prompt(state, cx) then
			return true
		end
		open_href(cx, build_prompt_op_href(state, "todo_assign", {
			cwd = state.cwd,
			id = tostring(entry.task.id),
			title = tostring(entry.task.title or ""),
		}), win)
		return true
	end
	return false
end

local function trigger_todo_unbind(state: QueueBlockState, cx: BlockCx, win: any?): boolean
	local entry = find_selected_todo(state)
	if not entry or entry.kind ~= "task" or not entry.task or not can_unbind_todo_task(entry.task) then
		return false
	end
	if not ensure_main_worktree_before_prompt(state, cx) then
		return true
	end
	open_href(cx, build_prompt_op_href(state, "todo_unbind", {
		cwd = state.cwd,
		id = tostring(entry.task.id),
		title = tostring(entry.task.title or ""),
	}), win)
	return true
end

local function toggle_automation(state: QueueBlockState)
	state.automation = not state.automation
	state.judge_candidate = nil
	state.auto_pending_confirm = nil
	state.auto_batch_preview = nil
	state.auto_show_diff = false
	if state.automation then
		state.auto_section = state.auto_section or "policy"
		if state.snap and state.snap.meta then
			ensure_auto_draft(state, state.snap, state.snap.meta)
		end
		if state.auto_section == "migration" and not state.auto_export_json then
			fetch_config_export(state)
		end
	else
		state.auto_draft = nil
	end
end

-- Load the operator profile on demand in a separate process, never on the heartbeat worker.
local function configure_judge(state: QueueBlockState, snap: QueueSnapshot, mode: string)
	local cwd = resolve_main_worktree_cwd(state)
	if not cwd or not snap.meta or not snap.common_dir then
		state.cx:toast("error", t("queue.toast_no_main_worktree"))
		return
	end
	if mode == "enable" and not state.judge_candidate then return end
	local current = snap.meta.judge_model
	local payload = tern.json.encode({mode=mode, cwd=cwd, commonDir=snap.common_dir, current=current, candidate=state.judge_candidate})
	state.judge_candidate = nil
	state.busy_op = true
	safe_render_block(state)
	local function finish(ok: boolean, result: any)
		state.busy_op = false
		if running_blocks[state.cx.pane] ~= state then return end
		local latest = state.snap
		if not ok then
			state.cx:toast("error", t("queue.toast_op_failed"), result)
		elseif mode == "preview" then
			if state.automation and latest and latest.common_dir == snap.common_dir and latest.meta and latest.meta.judge_model == current then
				state.judge_candidate = result
			end
		else
			state.cx:toast("success", t("queue.automation_updated"))
		end
		if mode ~= "preview" then refresh_dir(state.cwd, nil, nil) end
		safe_render_block(state)
	end
	local dir = norm_slashes(tern.plugin.dir) .. "/omp-extension"
	local started = pcall(function()
		tern.process.run({bun_exe(), "--no-env-file", "--no-install", dir .. "/team-verdict.ts", "--judge-settings"},
			{cwd = dir, stdin = payload, timeout_ms = 20000}, function(res: ProcessResult)
				local valid, reply = pcall(tern.json.decode, res.stdout or "")
				if not valid or type(reply) ~= "table" then
					finish(false, t("queue.judge_unavailable"))
				elseif res.status ~= 0 or not reply.ok then
					finish(false, reply.error or t("queue.judge_unavailable"))
				else
					finish(true, reply.role)
				end
			end)
	end)
	if not started then finish(false, t("queue.judge_unavailable")) end
end

-- ==========================================================================
-- Block Registration (`omp-merge.queue`)
-- ==========================================================================

tern.block.define("queue", {
	font = "sans",

	init = function(cx: BlockCx, args: { string }, saved: any): QueueBlockState
		local cwd = (args and args[1] and args[1] ~= "" and args[1]) or cx.cwd or "."
		local saved_tab = if type(saved) == "table"
			and (saved.tab == "active" or saved.tab == "all" or saved.tab == "todo" or saved.tab == "peers")
			then saved.tab
			else "active"
		local saved_sizes = if type(saved) == "table" and type(saved.sizes) == "table" and #saved.sizes == 2
			then saved.sizes
			else nil

		local cached_snap = snapshots_by_dir[norm_key(cwd)]
		if cached_snap and not cached_snap.is_git then
			cached_snap = nil
		end

		local state: QueueBlockState = {
			cx = cx,
			cwd = cwd,
			tab = saved_tab,
			selected_id = nil,
			selected_todo_key = nil,
			selected_peer_key = nil,
			sizes = get_pref_sizes(saved_sizes),
			snap = cached_snap,
			board = project_todo(if cached_snap then cached_snap.todo else nil),
			loading = true,
			busy_op = false,
			error_msg = nil,
		}
		if state.snap then
			sync_selection(state)
		end
		running_blocks[cx.pane] = state
		active_widget_cwd = cwd

		refresh_dir(cwd, function(snap, err)
			state.loading = false
			if not snap then
				state.error_msg = err
				safe_render_block(state)
			end
		end, nil)
		ensure_poll_loop()
		return state
	end,

	title = function(state: QueueBlockState): string
		local snap = state.snap
		local name = if snap and snap.repo_name and snap.repo_name ~= ""
			then snap.repo_name
			else repo_short_name(state.cwd)
		if snap and snap.initialized and snap.meta then
			return t("queue.title_target", { name = name, branch = snap.meta.target_branch })
		end
		return t("queue.title", { name = name })
	end,

	save = function(state: QueueBlockState): any
		return {
			tab = state.tab,
			sizes = state.sizes,
		}
	end,

	unmount = function(state: QueueBlockState)
		if running_blocks[state.cx.pane] == state then
			running_blocks[state.cx.pane] = nil
		end
	end,

	view = function(state: QueueBlockState): BlockView
		local snap = state.snap
		if state.error_msg and state.error_msg ~= "" and (not snap or not snap.is_git) then
			return {
				main = ui.node("col", { key = "err-root", role = "omq-root", gap = "sm", grow = 1 }, {
					build_toolbar(state),
					ui.node("empty", {
						icon = "warn",
						title = t("queue.toast_op_failed"),
						text = state.error_msg,
					}),
				}),
				dock = build_dock(state),
			}
		end

		if not snap then
			return {
				main = ui.node("col", { key = "load-root", role = "omq-root", gap = "sm", grow = 1 }, {
					build_toolbar(state),
					ui.progress(nil, t("queue.loading")),
				}),
				dock = build_dock(state),
			}
		end

		if not snap.initialized then
			return {
				main = ui.node("col", { key = "uninit-root", role = "omq-root", grow = 1 }, {
					build_toolbar(state),
					build_onboarding(state),
				}),
				dock = build_dock(state),
			}
		end

		if state.automation and snap.meta then
			return {
				main = ui.node("col", { key = "settings-root", role = "omq-root", grow = 1 }, {
					build_toolbar(state), build_automation(state, snap, snap.meta),
				}),
				dock = build_dock(state),
			}
		end

		local board = state.tab == "todo"
		local body = build_list(state, snap)
		local detail = build_detail(state, snap)
		if detail then
			-- Keep the board full-width and leave the saved horizontal split untouched.
			local stacked = board or state.cx.cols < 108
			local list_share = if board then 0.58 elseif state.tab == "peers" then 0.55 else 0.40
			body = ui.node("split", {
				key = if board then "board-split" elseif stacked then "queue-stack" else "queue-split",
				variant = "hairline",
				dir = if stacked then "col" else "row",
				sizes = if stacked then { list_share, 1 - list_share } else state.sizes,
				min = if stacked then { 0.26, 0.30 } else { "34ch", "38ch" },
				grow = 1,
			}, { body, detail })
		end

		local content: { Node } = {
			build_toolbar(state),
			if board then build_todo_progress(state.board) else build_stats_bar(snap, state.tab),
			build_tabs(state, snap, state.board.total),
		}
		if state.tab == "peers" and state.bind_report then
			table.insert(content, ui.node("text", {
				key = "binding-result", spans = { ui.span(state.bind_report, "muted") },
				truncate = "end", title = state.bind_report,
			}))
		end
		if state.tab == "peers" then
			local duty_panel = build_duty_panel(state, snap)
			if duty_panel then
				table.insert(content, duty_panel)
			end
		end
		table.insert(content, body)
		return {
			main = ui.node("col", { key = "root", role = "omq-root", grow = 1 }, content),
			dock = build_dock(state),
		}
	end,

	event = function(state: QueueBlockState, ev: UiEvent, cx: BlockCx)
		if ev.ev == "change" and ev.id == "main.queue-split" and type(ev.value) == "table" and #ev.value == 2 then
			state.sizes = ev.value
			set_pref_sizes(ev.value)
			return
		end

		if ev.ev == "select" and ev.id == "main.tabs" then
			local tab = ev.item
			if tab == "active" or tab == "all" or tab == "todo" or tab == "peers" then
				state.tab = tab
				sync_selection(state)
			end
			return
		end
		if (ev.ev == "select" or ev.ev == "activate") and type(ev.item) == "string" then
			local todo_key = string.match(ev.item, "%.todo:([^.]+)$")
			if string.sub(ev.item, 1, 4) == "req:" then
				local id_num = tonumber(string.sub(ev.item, 5))
				if id_num then
					state.selected_id = id_num
					if ev.ev == "activate" then
						local req = find_selected_request(state)
						if req then
							cx:open("tern-omp-merge:focus?cwd=" .. url_encode(req.source_worktree), { window = ev.window })
						end
					end
				end
			elseif state.tab == "todo" and todo_key then
				local previous = state.selected_todo_key
				state.selected_todo_key = todo_key
				if not find_selected_todo(state) then
					state.selected_todo_key = previous
					return
				end
				if ev.ev == "activate" then
					local wt = current_target_worktree(state)
					if wt then
						cx:open("tern-omp-merge:focus?cwd=" .. url_encode(wt), { window = ev.window })
					else
						trigger_todo_assign(state, cx, ev.window)
					end
				end
			elseif string.sub(ev.item, 1, 5) == "peer:" then
				state.member_picker = nil
				state.more_peer_key = nil
				state.selected_peer_key = string.sub(ev.item, 6)
				if ev.ev == "activate" then
					local wt = current_target_worktree(state)
					if wt then
						cx:open("tern-omp-merge:focus?cwd=" .. url_encode(wt), { window = ev.window })
					end
				end
			end
			return
		end

		if ev.ev ~= "action" then
			return
		end

		local act = ev.act or ""
		local val = ev.value
		if act == "automation" then
			toggle_automation(state)
			return
		end
		if state.automation and act ~= "refresh" then
			local snap = state.snap
			if state.busy_op or not snap or not snap.initialized or not snap.meta then return end
			local meta = snap.meta
			local is_main = is_in_main_worktree(state, snap)
			local draft = ensure_auto_draft(state, snap, meta)

			if act == "auto_nav" and type(val) == "string" then
				if val == "policy" or val == "sensitive" or val == "gate" or val == "dispatch" or val == "migration" or val == "audit" then
					state.auto_section = val
					if val == "migration" and (not state.auto_export_json or state.auto_export_version ~= meta.config_version) then
						fetch_config_export(state)
					end
				end
			elseif act == "auto_toggle_diff" then
				state.auto_show_diff = not state.auto_show_diff
			elseif act == "auto_cancel" then
				local _, dlines = compute_draft_patch(meta, draft, snap)
				state.auto_pending_confirm = nil
				state.auto_batch_preview = nil
				state.auto_show_diff = false
				if #dlines > 0 then
					state.auto_draft = meta_to_draft(meta, snap)
					cx:toast("info", t("queue.auto_draft_discarded"))
				else
					toggle_automation(state)
				end
			elseif act == "auto_confirm_cancel" then
				state.auto_pending_confirm = nil
			elseif act == "auto_confirm_toggle_verify" then
				if state.auto_pending_confirm then
					state.auto_pending_confirm.accept_verify_cmd = not (state.auto_pending_confirm.accept_verify_cmd == true)
				end
			elseif act == "auto_confirm_toggle_conflict" then
				if state.auto_pending_confirm then
					state.auto_pending_confirm.conflict_resolution = if state.auto_pending_confirm.conflict_resolution == "incoming" then "keep" else "incoming"
				end
			elseif act == "auto_confirm_apply" then
				execute_pending_confirm(state)
			elseif act == "auto_save" then
				run_save_draft_dry_run(state)
			elseif act == "auto_reset_defaults" then
				run_reset_defaults_dry_run(state)
			elseif act == "judge" then
				if val == "cancel" then
					state.judge_candidate = nil
				elseif not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
				elseif val == "preview" or val == "enable" or val == "disable" then
					configure_judge(state, snap, val)
				end
			elseif act == "draft_policy" and (val == "strict" or val == "tiered") then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.judge_policy = val
				state.auto_pending_confirm = nil
			elseif act == "draft_thr" and type(val) == "string" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				local dim, delta_s = string.match(val, "^([^:]+):([%+%-]?%d+)$")
				local delta = tonumber(delta_s or "")
				if dim and delta then
					if dim == "review" then
						draft.judge_review_pct = math.clamp(draft.judge_review_pct + delta, 1, 100)
					elseif dim == "tests" then
						draft.judge_tests_pct = math.clamp(draft.judge_tests_pct + delta, 1, 100)
					elseif dim == "sensitive" then
						draft.judge_sensitive_pct = math.clamp(draft.judge_sensitive_pct + delta, 1, 100)
					end
					state.auto_pending_confirm = nil
				end
			elseif act == "draft_thr_prompt" and type(val) == "string" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				local cur_v = if val == "review" then draft.judge_review_pct elseif val == "tests" then draft.judge_tests_pct else draft.judge_sensitive_pct
				local dname = if val == "review" then t("queue.auto_thr_review") elseif val == "tests" then t("queue.auto_thr_tests") else t("queue.auto_thr_sensitive")
				cx:open(build_prompt_op_href(state, "auto_threshold", { cwd = state.cwd, dim = val, name = dname, current = tostring(cur_v) }), { window = ev.window })
			elseif act == "draft_thr_reset" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.judge_review_pct = 85
				draft.judge_tests_pct = 80
				draft.judge_sensitive_pct = 85
				state.auto_pending_confirm = nil
			elseif act == "auto_sens_search" then
				cx:open(build_prompt_op_href(state, "auto_sens_search", { cwd = state.cwd, current = state.auto_sens_search or "" }), { window = ev.window })
			elseif act == "auto_sens_search_clear" then
				state.auto_sens_search = ""
			elseif act == "auto_sens_source" and type(val) == "string" then
				state.auto_sens_source = val
			elseif act == "auto_sens_toggle_desc" and type(val) == "string" then
				local idx = tonumber(val)
				local r = if idx then draft.sensitive_rules[idx] else nil
				if r then
					state.auto_sens_expanded = if state.auto_sens_expanded == r.pattern then nil else r.pattern
				end
			elseif act == "auto_glob_add" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				cx:open(build_prompt_op_href(state, "auto_glob_add", { cwd = state.cwd }), { window = ev.window })
			elseif act == "auto_glob_edit" and type(val) == "string" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				local idx = tonumber(val)
				if idx and draft.sensitive_rules[idx] then
					local r = draft.sensitive_rules[idx]
					local encoded_cur = r.pattern
					if r.name ~= "" or r.description ~= "" then
						encoded_cur = r.pattern .. " | " .. r.name .. (if r.description ~= "" then (" | " .. r.description) else "")
					end
					cx:open(build_prompt_op_href(state, "auto_glob_edit", { cwd = state.cwd, index = tostring(idx), current = encoded_cur }), { window = ev.window })
				end
			elseif act == "auto_glob_del" and type(val) == "string" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				local idx = tonumber(val)
				if idx and draft.sensitive_rules[idx] then
					table.remove(draft.sensitive_rules, idx)
					state.auto_pending_confirm = nil
				end
			elseif act == "auto_glob_batch" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				cx:open(build_prompt_op_href(state, "auto_glob_batch", { cwd = state.cwd }), { window = ev.window })
			elseif act == "auto_batch_toggle_conflict" then
				if state.auto_batch_preview then
					state.auto_batch_preview.conflict_resolution = if state.auto_batch_preview.conflict_resolution == "incoming" then "keep" else "incoming"
				end
			elseif act == "auto_batch_apply" then
				if is_main and state.auto_batch_preview then
					local added_n, total_n = apply_batch_preview(draft, state.auto_batch_preview)
					state.auto_batch_preview = nil
					state.auto_pending_confirm = nil
					cx:toast("success", t("queue.auto_sens_batch_added", { added = tostring(added_n), total = tostring(total_n) }))
				end
			elseif act == "auto_batch_cancel" then
				state.auto_batch_preview = nil
			elseif act == "auto_glob_copy" then
				local lines: { string } = {}
				for _, r in draft.sensitive_rules do
					if r.name ~= "" or r.description ~= "" then
						table.insert(lines, r.pattern .. " | " .. r.name .. (if r.description ~= "" then (" | " .. r.description) else ""))
					else
						table.insert(lines, r.pattern)
					end
				end
				pcall(function()
					cx:copy(table.concat(lines, "\n"))
				end)
				cx:toast("success", t("queue.auto_sens_copied", { count = tostring(#draft.sensitive_rules) }))
			elseif act == "auto_glob_reset" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				local defs: { SensitiveRule } = {}
				for _, g in default_globs_for_snap(snap) do
					table.insert(defs, { pattern = g, name = "", description = "", source = "default" })
				end
				draft.sensitive_rules = defs
				state.auto_pending_confirm = nil
			elseif act == "auto_sens_test_mode" and (val == "draft" or val == "saved") then
				state.auto_test_use_draft = (val == "draft")
			elseif act == "auto_sensitive_test" then
				local prev_q = if state.auto_sensitive_test then state.auto_sensitive_test.query else ""
				cx:open(build_prompt_op_href(state, "auto_sensitive_test", { cwd = state.cwd, current = prev_q }), { window = ev.window })
			elseif act == "auto_sensitive_test_mr" then
				local req = find_selected_request(state)
				if req and #(req.changed_files or {}) > 0 then
					run_sensitive_match_test(state, req.changed_files, "#MR" .. tostring(req.id) .. " (" .. tostring(#req.changed_files) .. ")")
				end
			elseif act == "auto_sens_test_clear" then
				state.auto_sensitive_test = nil
			elseif act == "auto_target_branch" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				cx:open(build_prompt_op_href(state, "auto_target_branch", { cwd = state.cwd, current = draft.target_branch }), { window = ev.window })
			elseif act == "auto_verify_cmd" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				cx:open(build_prompt_op_href(state, "auto_verify_cmd", { cwd = state.cwd, current = draft.verify_cmd }), { window = ev.window })
			elseif act == "draft_max_rounds" and type(val) == "string" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				local rn = tonumber(val)
				if rn and rn >= 1 and rn <= 20 then
					draft.max_rounds = math.floor(rn)
					state.auto_pending_confirm = nil
				end
			elseif act == "auto_max_rounds" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				cx:open(build_prompt_op_href(state, "auto_max_rounds", { cwd = state.cwd, current = tostring(draft.max_rounds) }), { window = ev.window })
			elseif act == "draft_merge_strategy" and (val == "ff-first" or val == "no-ff" or val == "ff-only") then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.merge_strategy = val
				state.auto_pending_confirm = nil
			elseif act == "draft_todo_auto" and (val == "on" or val == "off") then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.todo_auto_dispatch = (val == "on")
				state.auto_pending_confirm = nil
			elseif act == "auto_cooldown" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				cx:open(build_prompt_op_href(state, "auto_cooldown", { cwd = state.cwd, current = tostring(draft.todo_cooldown_sec) }), { window = ev.window })
			elseif act == "draft_member_agent" and (val == "omp" or val == "agy") then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.member_agent = val
				state.auto_pending_confirm = nil
			elseif act == "draft_member_fast" and (val == "on" or val == "off") then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.member_fast = val
				state.auto_pending_confirm = nil
			elseif act == "draft_round_policy" and (val == "legacy" or val == "categorized") then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.round_policy = val
				state.auto_pending_confirm = nil
			elseif act == "draft_pre_review" and (val == "on" or val == "off") then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.pre_review_enabled = (val == "on")
				state.auto_pending_confirm = nil
			elseif act == "draft_pre_required" and (val == "on" or val == "off") then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.pre_review_required = (val == "on")
				state.auto_pending_confirm = nil
			elseif act == "draft_watchdog" and (val == "on" or val == "off") then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.watchdog_enabled = (val == "on")
				state.auto_pending_confirm = nil
			elseif act == "draft_build_slots" and type(val) == "string" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				local sn = tonumber(val)
				if sn and sn >= 0 and sn <= 16 then
					draft.resource_build_slots = math.floor(sn)
					state.auto_pending_confirm = nil
				end
			elseif act == "draft_reg_excl" and (val == "on" or val == "off") then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				draft.resource_regression_exclusive = (val == "on")
				state.auto_pending_confirm = nil
			elseif act == "member_budget" and val then
				local peer = main_runtime(snap)
				local count = tonumber(val)
				if not peer or not count or count == peer.member_budget then return end
				state.busy_op = true
				team_call({op="budget", pane=peer.tern_pane, sid=peer.session_id, count=count}, function(reply)
					state.busy_op = false
					if running_blocks[cx.pane] ~= state then return end
					if not reply.ok then cx:toast("error", t("queue.toast_op_failed"), reply.error) end
					refresh_dir(state.cwd, nil, nil)
				end)
			elseif act == "auto_export_refresh" then
				fetch_config_export(state)
			elseif act == "auto_export_copy" then
				if type(state.auto_export_json) == "string" and state.auto_export_json ~= "" then
					pcall(function()
						cx:copy(state.auto_export_json)
					end)
					cx:toast("success", t("queue.auto_mig_copied"))
				else
					fetch_config_export(state)
				end
			elseif act == "auto_import_merge" or act == "auto_import_overwrite" then
				if not is_main then
					cx:toast("error", t("queue.auto_readonly_short"))
					return
				end
				local mode = if act == "auto_import_overwrite" then "overwrite" else "merge"
				cx:open(build_prompt_op_href(state, "auto_import_json", { cwd = state.cwd, mode = mode }), { window = ev.window })
			end
			return
		end
		if act == "refresh" then
			state.loading = true
			safe_render_block(state)
			if state.automation and state.auto_section == "migration" then
				fetch_config_export(state)
			end
			refresh_dir(state.cwd, function(snap, err)
				state.loading = false
				if not snap and err and running_blocks[state.cx.pane] == state then
					state.error_msg = err
					pcall(function()
						cx:toast("error", t("queue.toast_op_failed"), err)
					end)
				end
				safe_render_block(state)
			end, nil)
		elseif act == "init_default" then
			execute_block_op(state, { "init" }, t("queue.toast_inited"), false)
		elseif act == "init_gate" then
			execute_block_op(
				state,
				{ "init", "--verify-cmd=cmake --build build --config Release" },
				t("queue.toast_inited"),
				false
			)
		elseif act == "toggle_pause" then
			local is_paused = if state.snap and state.snap.meta then state.snap.meta.paused else false
			execute_block_op(
				state,
				{ if is_paused then "resume" else "pause" },
				if is_paused then t("queue.toast_resumed") else t("queue.toast_paused"),
				false
			)
		elseif act == "todo_lane" and state.tab == "todo" and type(val) == "string" then
			local lane = state.board.lanes[val]
			if lane and lane[1] then
				state.selected_todo_key = lane[1].key
			end
		elseif act == "todo_sync" then
			execute_block_op(state, { "todo", "sync", "--init-board" }, t("queue.toast_todo_synced"), true)
		elseif act == "todo_add" then
			if ensure_main_worktree_before_prompt(state, cx) then
				cx:open(build_prompt_op_href(state, "todo_add", { cwd = state.cwd }), { window = ev.window })
			end
		elseif act == "todo_assign" then
			trigger_todo_assign(state, cx, ev.window)
		elseif act == "todo_unbind" then
			trigger_todo_unbind(state, cx, ev.window)
		elseif act == "config_verify" then
			if ensure_main_worktree_before_prompt(state, cx) then
				local cur_cmd = if state.snap and state.snap.meta then state.snap.meta.verify_cmd else ""
				cx:open(build_prompt_op_href(state, "config_verify", { cwd = state.cwd, current = cur_cmd }), { window = ev.window })
			end
		elseif act == "focus_req" then
			local req = find_selected_request(state)
			if req then
				cx:open("tern-omp-merge:focus?cwd=" .. url_encode(req.source_worktree), { window = ev.window })
			end
		elseif act == "diff_req" then
			local req = find_selected_request(state)
			if req then
				cx:open(build_request_diff_href(state, req), { window = ev.window })
			end
		elseif act == "focus_todo" and type(val) == "string" then
			cx:open("tern-omp-merge:focus?cwd=" .. url_encode(val), { window = ev.window })
		elseif act == "diff_todo" then
			local href = build_selected_todo_diff_href(state)
			if href then
				cx:open(href, { window = ev.window })
			end
		elseif act == "bind_online" then
			bind_online(state)
		elseif act == "peer_more" and state.tab == "peers" and val == state.selected_peer_key then
			state.more_peer_key = if state.more_peer_key then nil else state.selected_peer_key
		elseif act == "manage_member" and type(val) == "string" then
			manage_member(state, val, ev.window)
		elseif act == "force_unbind_peer" and type(val) == "string" then
			trigger_force_unbind_offline(state, val, ev.window)
		elseif act == "select_member" and type(val) == "string" then
			select_member(state, val)
		elseif act == "resume_peer" and type(val) == "string" then
			resume_peer(state, val)
		elseif act == "focus_peer" and type(val) == "string" then
			cx:open("tern-omp-merge:focus?cwd=" .. url_encode(val), { window = ev.window })
		elseif act == "diff_peer" and type(val) == "string" then
			cx:open(build_diff_href(state, val, nil, nil, nil, nil), { window = ev.window })
		elseif act == "rework_peer" and type(val) == "string" and val ~= "" and val ~= "(detached)" then
			if ensure_main_worktree_before_prompt(state, cx) then
				cx:open(build_prompt_op_href(state, "rework_peer", { cwd = state.cwd, branch = val }), { window = ev.window })
			end
		elseif act == "approve_req" then
			local req = find_selected_request(state)
			if req and (req.status == "BLOCKED_HUMAN" or req.status == "CHANGES_REQUESTED") then
				cx:open(build_prompt_op_href(state, "approve_pick", {
					cwd = state.cwd,
					id = tostring(req.id),
					head = req.head_sha,
					branch = req.source_branch,
				}), { window = ev.window })
			end
		elseif act == "reject_req" then
			local req = find_selected_request(state)
			if req then
				if not can_reject_request(req.status) then
					cx:toast("warning", t("queue.toast_reject_forbidden"))
					return
				end
				cx:open(build_prompt_op_href(state, "reject_note", {
					cwd = state.cwd,
					id = tostring(req.id),
					head = req.head_sha,
					branch = req.source_branch,
				}), { window = ev.window })
			end
		elseif act == "requeue_req" then
			trigger_requeue_req(state, cx)
		elseif act == "extend_rework" then
			trigger_extend_rework(state, cx, ev.window)
		elseif act == "safety_return" then
			trigger_safety_return(state, cx, ev.window)
		elseif act == "supplement_evidence" then
			trigger_supplement_evidence(state, cx)
		elseif act == "close_collab" and type(val) == "string" then
			execute_block_op(
				state,
				{ "collab", "close", "--id", val },
				t("queue.toast_collab_closed", { id = val }),
				false
			)
		elseif act == "confirm_recovery_prop" and type(val) == "string" then
			local cid, rid = string.match(val, "^(%d+):(%d+)$")
			if cid and rid then
				local req = if state.snap then find_request_by_id(state.snap, tonumber(rid)) else nil
				local extra = 1
				local open_list = if state.snap and state.snap.observability
					then (if type(state.snap.observability.open_collabs) == "table" then state.snap.observability.open_collabs elseif type(state.snap.observability.collab_requests) == "table" then state.snap.observability.collab_requests else nil)
					else nil
				if open_list then
					for _, c in open_list do
						if tostring(c.id) == cid and type(c.payload) == "table" and type(c.payload.extra_rounds) == "number" then
							extra = math.clamp(math.floor(c.payload.extra_rounds), 1, 5)
							break
						end
					end
				end
				local args: { string } = {
					"recover", "--id", rid, "--action=extend_rework",
					"--extra-rounds=" .. tostring(extra),
				}
				if req then
					table.insert(args, "--expected-head=" .. req.head_sha)
				end
				execute_block_op(state, args, t("queue.toast_extended", { id = rid, rounds = tostring(extra) }), false)
			end
		elseif act == "force_release_lease" and type(val) == "string" then
			execute_block_op(
				state,
				{ "resource", "force_release", "--id", val },
				t("queue.toast_resource_released", { id = val }),
				false
			)
		end
	end,

	key = function(state: QueueBlockState, key: Key, cx: BlockCx): boolean?
		if key.ctrl or key.alt or key.meta then
			return false
		end
		local k = key.name
		if (k == "t" and state.snap and state.snap.initialized) or (state.automation and k == "escape") then
			toggle_automation(state)
			return true
		end
		if state.automation and k ~= "r" and k ~= "f5" and k ~= "q" then return false end
		if k == "j" or k == "down" then
			return move_selection(state, 1)
		elseif k == "k" or k == "up" then
			return move_selection(state, -1)
		elseif k == "1" then
			if state.tab == "active" then
				return false
			end
			state.tab = "active"
			sync_selection(state)
			return true
		elseif k == "2" then
			if state.tab == "all" then
				return false
			end
			state.tab = "all"
			sync_selection(state)
			return true
		elseif k == "3" then
			if state.tab == "todo" then
				return false
			end
			state.tab = "todo"
			sync_selection(state)
			return true
		elseif k == "4" then
			if state.tab == "peers" then
				return false
			end
			state.tab = "peers"
			sync_selection(state)
			return true
		elseif k == "r" or k == "f5" then
			state.loading = true
			safe_render_block(state)
			refresh_dir(state.cwd, function(snap, err)
				state.loading = false
				if not snap and err and running_blocks[state.cx.pane] == state then
					state.error_msg = err
					pcall(function()
						cx:toast("error", t("queue.toast_op_failed"), err)
					end)
				end
				safe_render_block(state)
			end, nil)
			return true
		elseif k == "p" then
			if state.snap and state.snap.initialized then
				local is_paused = if state.snap.meta then state.snap.meta.paused else false
				execute_block_op(
					state,
					{ if is_paused then "resume" else "pause" },
					if is_paused then t("queue.toast_resumed") else t("queue.toast_paused"),
					false
				)
				return true
			end
			return false
		elseif k == "n" then
			if state.snap and state.snap.initialized then
				if ensure_main_worktree_before_prompt(state, cx) then
					cx:open(build_prompt_op_href(state, "todo_add", { cwd = state.cwd }))
				end
				return true
			end
			return false
		elseif k == "b" and state.tab == "peers" then
			return manage_member(state, nil)
		elseif k == "s" and state.tab == "peers" then
			return resume_peer(state, nil)
		elseif k == "g" then
			if state.tab == "todo" then
				return trigger_todo_assign(state, cx, nil)
			end
			return false
		elseif k == "a" then
			if state.tab == "active" or state.tab == "all" then
				local req = find_selected_request(state)
				if req and (req.status == "BLOCKED_HUMAN" or req.status == "CHANGES_REQUESTED") then
					cx:open(build_prompt_op_href(state, "approve_pick", {
						cwd = state.cwd,
						id = tostring(req.id),
						head = req.head_sha,
						branch = req.source_branch,
					}))
					return true
				end
			end
			return false
		elseif k == "x" then
			if state.tab == "todo" then
				return trigger_todo_unbind(state, cx, nil)
			elseif state.tab == "active" or state.tab == "all" then
				local req = find_selected_request(state)
				if req then
					if req.status == "MERGING" or req.status == "VERIFYING" then
						cx:toast("warning", t("queue.toast_reject_forbidden"))
						return true
					end
					if not can_reject_request(req.status) then
						return false
					end
					cx:open(build_prompt_op_href(state, "reject_note", {
						cwd = state.cwd,
						id = tostring(req.id),
						head = req.head_sha,
						branch = req.source_branch,
					}))
					return true
				end
			end
			return false
		elseif k == "u" then
			if state.tab == "active" or state.tab == "all" then
				return trigger_requeue_req(state, cx)
			end
			return false
		elseif k == "w" then
			if state.tab == "active" or state.tab == "all" then
				return trigger_extend_rework(state, cx, nil)
			end
			return false
		elseif k == "y" then
			if state.tab == "active" or state.tab == "all" then
				return trigger_safety_return(state, cx, nil)
			end
			return false
		elseif k == "e" then
			if state.tab == "active" or state.tab == "all" then
				return trigger_supplement_evidence(state, cx)
			end
			return false
		elseif k == "enter" then
			local wt = current_target_worktree(state)
			if wt then
				cx:open("tern-omp-merge:focus?cwd=" .. url_encode(wt))
				return true
			end
			return false
		elseif k == "d" then
			if state.tab == "active" or state.tab == "all" then
				local req = find_selected_request(state)
				if req then
					cx:open(build_request_diff_href(state, req))
					return true
				end
				return false
			elseif state.tab == "todo" then
				local href = build_selected_todo_diff_href(state)
				if href then
					cx:open(href)
					return true
				end
				return false
			end
			local wt = current_target_worktree(state)
			if wt then
				cx:open(build_diff_href(state, wt, nil, nil, nil, nil))
				return true
			end
			return false
		elseif k == "q" or k == "escape" then
			cx:open("tern-omp-merge:close")
			return true
		end
		return false
	end,
})

-- ==========================================================================
-- Native Commit Range Diff Block (`omp-merge.diff`)
-- ==========================================================================

local function get_diff_pref_sizes(fallback: { number }?): { number }
	local ok, v = pcall(tern.kv.get, KV_DIFF_SPLIT_SIZES)
	if ok and type(v) == "table" and #v == 2 and type(v[1]) == "number" and type(v[2]) == "number" then
		return { v[1], v[2] }
	end
	if type(fallback) == "table" and #fallback == 2 then
		return fallback
	end
	return { 0.32, 0.68 }
end

local function set_diff_pref_sizes(sizes: { number })
	if type(sizes) == "table" and #sizes == 2 and type(sizes[1]) == "number" and type(sizes[2]) == "number" then
		pcall(tern.kv.set, KV_DIFF_SPLIT_SIZES, { sizes[1], sizes[2] })
	end
end

local function get_diff_pref_mode(fallback: string?): string
	local ok, v = pcall(tern.kv.get, KV_DIFF_MODE)
	if ok and (v == "auto" or v == "unified" or v == "split") then
		return v
	end
	if fallback == "auto" or fallback == "unified" or fallback == "split" then
		return fallback
	end
	return "auto"
end

local function set_diff_pref_mode(mode: string)
	if mode == "auto" or mode == "unified" or mode == "split" then
		pcall(tern.kv.set, KV_DIFF_MODE, mode)
	end
end

local function diff_mode_label(mode: string): string
	if mode == "unified" then
		return t("diff.mode_unified")
	elseif mode == "split" then
		return t("diff.mode_split")
	end
	return t("diff.mode_auto")
end

local function diff_status_tone(status: string): string
	local s = string.upper(string.sub(status, 1, 1))
	if s == "A" then
		return "success"
	elseif s == "D" then
		return "error"
	elseif s == "M" then
		return "warning"
	elseif s == "R" or s == "C" then
		return "info"
	end
	return "muted"
end

local function format_diff_display_range(state: DiffBlockState): string
	if state.short_range ~= "" then
		return state.short_range
	end
	if state.base_sha ~= "" and state.head_sha ~= "" then
		return string.sub(state.base_sha, 1, 7) .. "..." .. string.sub(state.head_sha, 1, 7)
	end
	if state.head_sha ~= "" then
		return string.sub(state.head_sha, 1, 7)
	end
	return "HEAD"
end

local function resolve_diff_git_cwd(state: DiffBlockState): string
	if state.active_repo ~= "" and tern.fs.exists(state.active_repo) then
		return state.active_repo
	end
	if state.repo_fallback ~= "" and tern.fs.exists(state.repo_fallback) then
		return state.repo_fallback
	end
	if state.cwd ~= "" then
		return state.cwd
	end
	return state.repo_fallback
end

local function find_diff_file(state: DiffBlockState, path: string): DiffFileItem?
	for _, f in state.files do
		if f.path == path then
			return f
		end
	end
	return nil
end

local function build_diff_cli_args(base_sha: string, head_sha: string, selected_file: string): { string }
	local args: { string } = {
		"diff",
		"--base=" .. base_sha,
		"--head=" .. head_sha,
	}
	if selected_file ~= "" then
		table.insert(args, "--file=" .. selected_file)
	end
	return args
end

local function fetch_diff_data(state: DiffBlockState, requested_file: string?, clear_cache: boolean)
	state.request_seq += 1
	local seq = state.request_seq
	if clear_cache then
		state.patch_cache = {}
		state.loading = true
	else
		state.loading_patch = true
	end
	state.error_msg = nil

	local target_file = if requested_file ~= nil then requested_file else state.selected_file
	local cli_args = build_diff_cli_args(state.base_sha, state.head_sha, target_file)

	local function on_result(ok: boolean, data: any, err: string?, tried_repo: string, can_fallback: boolean)
		if seq ~= state.request_seq or running_diff_blocks[state.cx.pane] ~= state then
			return
		end
		if not ok then
			if
				can_fallback
				and state.repo_fallback ~= ""
				and norm_key(tried_repo) ~= norm_key(state.repo_fallback)
			then
				run_cli(state.repo_fallback, cli_args, function(ok2, data2, err2)
					on_result(ok2, data2, err2, state.repo_fallback, false)
				end)
				return
			end
			state.loading = false
			state.loading_patch = false
			state.error_msg = err or "diff failed"
			safe_render_diff_block(state)
			return
		end

		state.active_repo = tried_repo
		state.loading = false
		state.loading_patch = false
		state.error_msg = nil

		if type(data) == "table" then
			local payload = data :: DiffPayload
			if type(payload.base_sha) == "string" and payload.base_sha ~= "" then
				state.base_sha = payload.base_sha
			end
			if type(payload.head_sha) == "string" and payload.head_sha ~= "" then
				state.head_sha = payload.head_sha
			end
			if type(payload.short_range) == "string" and payload.short_range ~= "" then
				state.short_range = payload.short_range
			end
			if type(payload.commits) == "table" then
				state.commits = payload.commits
			else
				state.commits = {}
			end
			if type(payload.files) == "table" then
				state.files = payload.files
			else
				state.files = {}
			end
			state.total_files = if type(payload.total_files) == "number" then payload.total_files else #state.files

			local sel = ""
			if
				type(payload.selected_file) == "string"
				and payload.selected_file ~= ""
				and find_diff_file(state, payload.selected_file) ~= nil
			then
				sel = payload.selected_file
			elseif #state.files > 0 then
				sel = state.files[1].path
			end
			state.selected_file = sel
			state.patch = if type(payload.patch) == "string" then payload.patch else ""
			state.truncated = (payload.truncated == true)
			if sel ~= "" then
				state.patch_cache[sel] = {
					patch = state.patch,
					truncated = state.truncated,
				}
			end
		end

		safe_render_diff_block(state)
	end

	local repo_to_try = if state.active_repo ~= "" then state.active_repo else state.cwd
	run_cli(repo_to_try, cli_args, function(ok, data, err)
		on_result(ok, data, err, repo_to_try, true)
	end)
end

local function select_diff_file(state: DiffBlockState, path: string): boolean
	if path == "" or path == state.selected_file then
		return false
	end
	state.selected_file = path
	local cached = state.patch_cache[path]
	if cached then
		state.request_seq += 1
		state.patch = cached.patch
		state.truncated = cached.truncated
		state.loading_patch = false
		return true
	end
	state.patch = ""
	state.truncated = false
	fetch_diff_data(state, path, false)
	return true
end

local function move_diff_selection(state: DiffBlockState, delta: number): boolean
	if #state.files == 0 then
		return false
	end
	local idx = 1
	for i, f in state.files do
		if f.path == state.selected_file then
			idx = i
			break
		end
	end
	local next_idx = math.clamp(idx + delta, 1, #state.files)
	return select_diff_file(state, state.files[next_idx].path)
end

local function cycle_diff_mode(state: DiffBlockState)
	if state.diff_mode == "auto" then
		state.diff_mode = "unified"
	elseif state.diff_mode == "unified" then
		state.diff_mode = "split"
	else
		state.diff_mode = "auto"
	end
	set_diff_pref_mode(state.diff_mode)
end

local function build_diff_patch_node(patch: string, path: string, diff_mode: string): Node
	local ok_diff, diff_node = pcall(function()
		return ui.node("diff", {
			text = patch,
			path = path,
			mode = diff_mode,
		})
	end)
	if ok_diff and diff_node ~= nil then
		return diff_node
	end
	local ok_code_opts, code_node = pcall(function()
		return (ui.code :: any)(patch, { lang = "diff" })
	end)
	if ok_code_opts and code_node ~= nil then
		return code_node
	end
	return ui.code(patch, "diff")
end

local function build_diff_toolbar(state: DiffBlockState): Node
	local range_str = format_diff_display_range(state)
	local heading: string
	if state.req_id ~= "" and state.branch ~= "" then
		heading = t("diff.head_req", { id = state.req_id, branch = state.branch, range = range_str })
	elseif state.branch ~= "" then
		heading = t("diff.head_branch", { branch = state.branch, range = range_str })
	else
		heading = t("diff.head_range", { range = range_str })
	end

	local left_items: { Node } = {
		ui.node("text", {
			spans = { ui.span(heading, "strong") },
			wrap = "none",
		}),
		ui.badge(t("diff.badge_files", { count = state.total_files }), "info"),
		ui.badge(t("diff.badge_commits", { count = #state.commits }), "muted"),
	}

	local right_items: { Node } = {
		ui.button(t("diff.btn_mode", { mode = diff_mode_label(state.diff_mode) }), {
			keys = { "m" },
			size = "sm",
			actions = { click = "cycle_mode" },
		}),
		ui.button(t("diff.btn_git_open"), {
			keys = { "g" },
			size = "sm",
			actions = { click = "git_open" },
		}),
		ui.button(t("queue.btn_refresh"), {
			keys = { "r" },
			size = "sm",
			busy = state.loading,
			actions = { click = "refresh" },
		}),
	}

	return ui.node("row", { key = "diff-toolbar", role = "omq-diff-toolbar", gap = "sm", justify = "between" }, {
		ui.node("row", { key = "dtb-left", gap = "sm", align = "center" }, left_items),
		ui.node("row", { key = "dtb-right", gap = "xs", align = "center" }, right_items),
	})
end

local function build_diff_left_pane(state: DiffBlockState): Node
	local cols: { Col } = {
		{ id = "status", head = t("diff.col_status"), mono = true },
		{ id = "file", head = t("diff.col_file"), grow = 2 },
		{ id = "stats", head = t("diff.col_stats"), align = "end", mono = true },
	}
	local rows: { { Cell } | TableRow } = {}
	for _, f in state.files do
		local st = if type(f.status) == "string" and f.status ~= "" then f.status else "M"
		local stats_txt = if f.binary == true
			then t("diff.binary_short")
			else string.format("+%d -%d", tonumber(f.added) or 0, tonumber(f.deleted) or 0)
		local path_cell: Cell = if f.sensitive == true
			then { text = f.path, icon = "shield-alert", tone = "error" }
			else { text = f.path, icon = "file" }
		table.insert(rows, {
			id = "file:" .. f.path,
			title = f.path,
			cells = {
				{ badge = { text = st, tone = diff_status_tone(st) } },
				path_cell,
				stats_txt,
			},
		})
	end

	local sel_row = if state.selected_file ~= "" then ("file:" .. state.selected_file) else nil
	local stack: { Node } = {
		ui.table(cols, rows, {
			selectable = true,
			selected = sel_row,
			empty = t("diff.empty_title"),
		}),
	}

	if #state.commits > 0 then
		local commit_items: { Item } = {}
		for i, c in state.commits do
			if i > 20 then
				break
			end
			table.insert(commit_items, {
				icon = "branch",
				label = tostring(c.short_sha or string.sub(tostring(c.sha or ""), 1, 7)),
				detail = tostring(c.subject or ""),
			})
		end
		table.insert(stack, ui.section(t("diff.commits_head", { count = #state.commits }), {
			ui.list(commit_items),
		}))
	end

	return ui.node("col", { key = "diff-left", role = "omq-diff-left", grow = 1 }, {
		ui.node("scroll", { key = "diff-left-scroll", role = "omq-diff-scroll", grow = 1 }, {
			ui.node("col", { key = "diff-left-stack", gap = "sm" }, stack),
		}),
	})
end

local function build_diff_right_pane(state: DiffBlockState): Node
	local sel = find_diff_file(state, state.selected_file)
	if not sel then
		return ui.node("col", { key = "diff-right-empty", role = "omq-diff-right", grow = 1 }, {
			ui.node("empty", {
				icon = "branch",
				title = t("diff.empty_title"),
				text = t("diff.empty_desc"),
			}),
		})
	end

	local st = if type(sel.status) == "string" and sel.status ~= "" then sel.status else "M"
	local stats_txt = if sel.binary == true
		then t("diff.binary_short")
		else string.format("+%d -%d", tonumber(sel.added) or 0, tonumber(sel.deleted) or 0)

	local head_badges: { Node } = {
		ui.badge(st, diff_status_tone(st)),
		ui.node("text", {
			spans = { ui.span(sel.path, "mono strong") },
			wrap = "none",
		}),
		ui.badge(stats_txt, "muted"),
	}
	if sel.sensitive == true then
		table.insert(head_badges, ui.badge(t("diff.badge_sensitive"), "error"))
	end
	if state.truncated then
		table.insert(head_badges, ui.badge(t("diff.badge_truncated"), "warning"))
	end

	local head_bar = ui.node("row", { key = "diff-file-head", role = "omq-detail-head", justify = "between", align = "center" }, {
		ui.node("row", { key = "dfh-left", role = "omq-task-badges", gap = "sm", align = "center" }, head_badges),
	})

	local body_nodes: { Node } = {}
	if state.loading_patch then
		table.insert(body_nodes, ui.progress(nil, t("diff.loading_patch")))
	elseif sel.binary == true and state.patch == "" then
		table.insert(body_nodes, ui.node("empty", {
			icon = "file",
			title = sel.path,
			text = t("diff.binary_notice"),
		}))
	elseif state.patch == "" then
		table.insert(body_nodes, ui.node("empty", {
			icon = "file",
			title = sel.path,
			text = t("diff.empty_patch"),
		}))
	else
		if state.truncated then
			table.insert(body_nodes, ui.card(t("diff.truncated_title"), {
				ui.text(t("diff.truncated_desc")),
			}, { icon = "warn", tone = "warning" }))
		end
		local patch_node = build_diff_patch_node(state.patch, sel.path, state.diff_mode)
		table.insert(body_nodes, ui.card(sel.path, {
			ui.node("col", { key = "diff-patch-wrap", role = "omq-diff-patch" }, { patch_node }),
		}, { icon = "file" }))
	end

	return ui.node("col", { key = "diff-right", role = "omq-diff-right", grow = 1 }, {
		head_bar,
		ui.node("scroll", { key = "diff-right-scroll", role = "omq-diff-scroll", grow = 1 }, {
			ui.node("col", { key = "diff-right-stack", gap = "sm" }, body_nodes),
		}),
	})
end

local function build_diff_dock(state: DiffBlockState): Node
	local hint = ui.node("row", { key = "diff-dock", justify = "between" }, {
		ui.node("text", {
			spans = {
				ui.span("j/k", "key"), ui.span(" " .. t("diff.hint_nav") .. "  ", "muted"),
				ui.span("m", "key"), ui.span(" " .. t("diff.hint_mode") .. "  ", "muted"),
				ui.span("g", "key"), ui.span(" " .. t("diff.hint_git") .. "  ", "muted"),
				ui.span("r", "key"), ui.span(" " .. t("diff.hint_refresh") .. "  ", "muted"),
				ui.span("q/Esc", "key"), ui.span(" " .. t("diff.hint_close"), "muted"),
			},
			wrap = "none",
		}),
		ui.node("text", {
			spans = { ui.span(diff_mode_label(state.diff_mode), "dim") },
			wrap = "none",
		}),
	})
	return ui.node("col", { key = "diff-dock-wrap" }, { hint })
end

tern.block.define("diff", {
	font = "sans",

	init = function(cx: BlockCx, args: { string }, saved: any): DiffBlockState
		local cwd = (args and args[1] and args[1] ~= "" and args[1]) or cx.cwd or "."
		local base_sha = (args and args[2]) or ""
		local head_sha = (args and args[3]) or ""
		local branch = (args and args[4]) or ""
		local req_id = (args and args[5]) or ""
		local repo_fallback = (args and args[6]) or ""
		local saved_sizes: { number }? = nil
		local saved_mode: string? = nil

		if type(saved) == "table" then
			if (not args or not args[1] or args[1] == "") and type(saved.cwd) == "string" and saved.cwd ~= "" then
				cwd = saved.cwd
			end
			if base_sha == "" and type(saved.base_sha) == "string" then
				base_sha = saved.base_sha
			end
			if head_sha == "" and type(saved.head_sha) == "string" then
				head_sha = saved.head_sha
			end
			if branch == "" and type(saved.branch) == "string" then
				branch = saved.branch
			end
			if req_id == "" and type(saved.req_id) == "string" then
				req_id = saved.req_id
			end
			if repo_fallback == "" and type(saved.repo_fallback) == "string" then
				repo_fallback = saved.repo_fallback
			end
			if type(saved.sizes) == "table" and #saved.sizes == 2 then
				saved_sizes = saved.sizes
			end
			if type(saved.diff_mode) == "string" then
				saved_mode = saved.diff_mode
			end
		end

		local initial_repo = cwd
		if (initial_repo == "" or not tern.fs.exists(initial_repo)) and repo_fallback ~= "" then
			initial_repo = repo_fallback
		end

		local state: DiffBlockState = {
			cx = cx,
			cwd = cwd,
			active_repo = initial_repo,
			repo_fallback = repo_fallback,
			base_sha = base_sha,
			head_sha = head_sha,
			branch = branch,
			req_id = req_id,
			diff_mode = get_diff_pref_mode(saved_mode),
			sizes = get_diff_pref_sizes(saved_sizes),
			files = {},
			commits = {},
			short_range = "",
			total_files = 0,
			selected_file = "",
			patch = "",
			truncated = false,
			patch_cache = {},
			loading = true,
			loading_patch = false,
			error_msg = nil,
			request_seq = 0,
		}
		running_diff_blocks[cx.pane] = state
		fetch_diff_data(state, "", true)
		return state
	end,

	title = function(state: DiffBlockState): string
		if state.req_id ~= "" and state.branch ~= "" then
			return t("diff.title_req", { id = state.req_id, branch = state.branch })
		elseif state.branch ~= "" then
			return t("diff.title_branch", { branch = state.branch })
		end
		return t("diff.title_range", { range = format_diff_display_range(state) })
	end,

	save = function(state: DiffBlockState): any
		return {
			cwd = state.cwd,
			base_sha = state.base_sha,
			head_sha = state.head_sha,
			branch = state.branch,
			req_id = state.req_id,
			repo_fallback = state.repo_fallback,
			diff_mode = state.diff_mode,
			sizes = state.sizes,
		}
	end,

	unmount = function(state: DiffBlockState)
		if running_diff_blocks[state.cx.pane] == state then
			running_diff_blocks[state.cx.pane] = nil
		end
	end,

	view = function(state: DiffBlockState): BlockView
		if state.error_msg and state.error_msg ~= "" then
			return {
				main = ui.node("col", { key = "diff-err-root", role = "omq-root", gap = "sm", grow = 1 }, {
					build_diff_toolbar(state),
					ui.node("empty", {
						icon = "warn",
						title = t("diff.error_title"),
						text = state.error_msg,
					}),
				}),
				dock = build_diff_dock(state),
			}
		end

		if state.loading then
			return {
				main = ui.node("col", { key = "diff-load-root", role = "omq-root", gap = "sm", grow = 1 }, {
					build_diff_toolbar(state),
					ui.progress(nil, t("diff.loading")),
				}),
				dock = build_diff_dock(state),
			}
		end

		if #state.files == 0 then
			return {
				main = ui.node("col", { key = "diff-empty-root", role = "omq-root", gap = "sm", grow = 1 }, {
					build_diff_toolbar(state),
					ui.node("empty", {
						icon = "branch",
						title = t("diff.empty_title"),
						text = t("diff.empty_desc"),
					}),
				}),
				dock = build_diff_dock(state),
			}
		end

		local split = ui.node("split", {
			key = "diff-split",
			variant = "hairline",
			sizes = state.sizes,
			min = { "26ch", "44ch" },
			grow = 1,
		}, {
			build_diff_left_pane(state),
			build_diff_right_pane(state),
		})

		return {
			main = ui.node("col", { key = "diff-root", role = "omq-root", grow = 1 }, {
				build_diff_toolbar(state),
				split,
			}),
			dock = build_diff_dock(state),
		}
	end,

	event = function(state: DiffBlockState, ev: UiEvent, cx: BlockCx)
		if ev.ev == "change" and ev.id == "main.diff-split" and type(ev.value) == "table" and #ev.value == 2 then
			state.sizes = ev.value
			set_diff_pref_sizes(ev.value)
			return
		end

		if (ev.ev == "select" or ev.ev == "activate") and type(ev.item) == "string" then
			if string.sub(ev.item, 1, 5) == "file:" then
				select_diff_file(state, string.sub(ev.item, 6))
			end
			return
		end

		if ev.ev ~= "action" then
			return
		end

		local act = ev.act or ""
		if act == "cycle_mode" then
			cycle_diff_mode(state)
		elseif act == "git_open" then
			local git_cwd = resolve_diff_git_cwd(state)
			if git_cwd ~= "" then
				cx:open("tern-omp-merge:git_open?cwd=" .. url_encode(git_cwd), { window = ev.window })
			end
		elseif act == "refresh" then
			fetch_diff_data(state, state.selected_file, true)
		end
	end,

	key = function(state: DiffBlockState, key: Key, cx: BlockCx): boolean?
		if key.ctrl or key.alt or key.meta then
			return false
		end
		local k = key.name
		if k == "j" or k == "down" then
			return move_diff_selection(state, 1)
		elseif k == "k" or k == "up" then
			return move_diff_selection(state, -1)
		elseif k == "m" then
			cycle_diff_mode(state)
			return true
		elseif k == "g" then
			local git_cwd = resolve_diff_git_cwd(state)
			if git_cwd ~= "" then
				cx:open("tern-omp-merge:git_open?cwd=" .. url_encode(git_cwd))
				return true
			end
			return false
		elseif k == "r" or k == "f5" then
			fetch_diff_data(state, state.selected_file, true)
			return true
		elseif k == "q" or k == "escape" then
			cx:open("tern-omp-merge:close")
			return true
		end
		return false
	end,
})
