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

type QueueMeta = {
	paused: boolean,
	pause_reason: string,
	target_branch: string,
	verify_cmd: string,
	max_rounds: number,
	blocked_globs: { string },
	merge_strategy: string,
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
	online: boolean,
	session_id: string?,
	tern_pane: number?,
	agent_state: string,
	head_sha: string,
	short_sha: string,
	dirty: boolean,
	updated_at: number,
	dispatchable: boolean?,
	ineligible_reason: string?,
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
	conflict_status: string,
	review_feedback: string,
	verify_log: string,
	pre_merge_main_sha: string,
	merged_sha: string,
	human_override: boolean,
	claimed_by_pid: number?,
	diff_cmd: string,
	todo_task_id: number?,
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

type TodoCounts = {
	pending: number,
	in_progress: number,
	in_review: number,
	blocked: number,
	done: number,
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
	tasks: { TodoTaskItem }?,
	untracked_cards: { TodoCardItem }?,
	pending_cards: { TodoCardItem }?,
	eligible_worktrees: { EligibleWorktreeItem }?,
}

type TodoListEntry = {
	key: string,
	kind: string, -- "task" | "card"
	task: TodoTaskItem?,
	card: TodoCardItem?,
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
	todo: TodoSnapshot?,
	error: string?,
}

type QueueBlockState = {
	cx: BlockCx,
	cwd: string,
	tab: string, -- "active" | "all" | "todo" | "peers"
	selected_id: number?,
	selected_todo_key: string?,
	selected_peer_key: string?,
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

local function todo_status_tone(st: string): string
	if st == "BLOCKED" then
		return "error"
	elseif st == "IN_PROGRESS" or st == "IN_REVIEW" then
		return "accent"
	elseif st == "PENDING" or st == "UNTRACKED" then
		return "info"
	elseif st == "DONE" then
		return "success"
	end
	return "muted"
end

local function todo_status_label(st: string): string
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

local function ordered_todo_entries(snap: QueueSnapshot?): { TodoListEntry }
	local out: { TodoListEntry } = {}
	if not snap or not snap.todo then
		return out
	end
	local todo = snap.todo
	local active_tasks: { TodoTaskItem } = {}
	local terminal_tasks: { TodoTaskItem } = {}
	for _, task in (todo.tasks or {}) do
		if task.status == "DONE" or task.status == "CANCELLED" or task.status == "REJECTED" then
			table.insert(terminal_tasks, task)
		else
			table.insert(active_tasks, task)
		end
	end
	for _, task in active_tasks do
		table.insert(out, {
			key = "task:" .. tostring(task.id),
			kind = "task",
			task = task,
			card = nil,
		})
	end
	for _, card in get_untracked_cards(todo) do
		table.insert(out, {
			key = "card:" .. tostring(card.line_no),
			kind = "card",
			task = nil,
			card = card,
		})
	end
	for _, task in terminal_tasks do
		table.insert(out, {
			key = "task:" .. tostring(task.id),
			kind = "task",
			task = task,
			card = nil,
		})
	end
	return out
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

	local todo_entries = ordered_todo_entries(snap)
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
end

local function find_selected_request(state: QueueBlockState): MergeRequestItem?
	return find_request_by_id(state.snap, state.selected_id)
end

local function find_selected_todo(state: QueueBlockState): TodoListEntry?
	if state.selected_todo_key == nil then
		return nil
	end
	for _, entry in ordered_todo_entries(state.snap) do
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

local function run_cli(cwd: string, cli_args: { string }, cb: (ok: boolean, data: any, err: string?) -> ())
	local py = resolve_python_exe()
	local argv: { string } = { py, "-B", "-E", cli_script_path(), "--cwd=" .. cwd, "--json" }
	for _, a in cli_args do
		table.insert(argv, a)
	end
	local run_cwd = if tern.fs.exists(cwd) then cwd else tern.plugin.dir
	local ok_spawn, spawn_err = pcall(function()
		tern.process.run(argv, { cwd = run_cwd, timeout_ms = 12000 }, function(res: ProcessResult)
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

local function run_write_cli(snap: QueueSnapshot?, cwd: string, args: { string }, cb: (boolean, any, string?) -> ())
	if not snap or not snap.common_dir or snap.common_dir == "" then
		cb(false, nil, t("queue.toast_no_main_worktree"))
		return
	end
	table.insert(args, 1, "--expected-common-dir=" .. snap.common_dir)
	run_cli(cwd, args, cb)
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
			bstate.snap = snap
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

	run_cli(cwd, { "status", "--limit", "60" }, function(ok, data, err)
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
			local st_txt = if p.online
				then t("queue.peer_online", { pid = tostring(p.omp_pid or 0) })
				else t("queue.peer_offline")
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
		elseif op == "config_verify" then
			local main_cwd = resolve_main_worktree_cwd_from_snap(snap)
			if not main_cwd then
				local msg = t("queue.toast_no_main_worktree")
				cx:toast("error", msg)
				pcall(function()
					ev:reply({ ok = false, error = msg, toasted = true })
				end)
				return
			end
			local verify_cmd = tostring(data.verify_cmd or "")
			target_cwd = main_cwd
			cli_args = { "config", "--verify-cmd=" .. verify_cmd }
			ok_toast = t("queue.toast_config_updated")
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
	if data.kind == "focus_cwd" and type(data.cwd) == "string" and data.cwd ~= "" then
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
	local auto_on = if snap and snap.todo then (snap.todo.auto_dispatch == true) else false

	local left_items: { Node } = {
		ui.node("text", {
			spans = {
				ui.span(repo_name, "strong"),
				ui.span("  ->  ", "dim"),
				ui.span(target_br, "accent mono"),
			},
			wrap = "none",
		}),
	}

	if snap and snap.initialized and snap.meta then
		if snap.meta.paused then
			table.insert(left_items, ui.badge(t("widget.card_state_paused"), "warning"))
		else
			table.insert(left_items, ui.badge(t("widget.card_state_running"), "success"))
		end
		if auto_on then
			table.insert(left_items, ui.badge(t("queue.badge_auto_on"), "info"))
		end
		if snap.meta.verify_cmd ~= "" then
			table.insert(left_items, ui.badge(snap.meta.verify_cmd, "muted"))
		end
	end

	local right_items: { Node } = {}
	if snap and snap.initialized and snap.meta then
		table.insert(right_items, ui.button(t("queue.btn_todo_add"), {
			keys = { "n" },
			size = "sm",
			busy = state.busy_op,
			actions = { click = "todo_add" },
		}))
		table.insert(right_items, ui.button(
			if auto_on then t("queue.btn_auto_off") else t("queue.btn_auto_on"),
			{
				keys = { "t" },
				size = "sm",
				on = auto_on,
				variant = if auto_on then "primary" else "default",
				busy = state.busy_op,
				actions = { click = "toggle_auto" },
			}
		))
		table.insert(right_items, ui.button(t("queue.btn_todo_sync"), {
			size = "sm",
			busy = state.busy_op,
			actions = { click = "todo_sync" },
		}))
		table.insert(right_items, ui.button(t("queue.btn_config_verify"), {
			size = "sm",
			busy = state.busy_op,
			actions = { click = "config_verify" },
		}))
		table.insert(right_items, ui.button(
			if snap.meta.paused then t("queue.btn_resume") else t("queue.btn_pause"),
			{
				keys = { "p" },
				size = "sm",
				variant = if snap.meta.paused then "primary" else "default",
				busy = state.busy_op,
				actions = { click = "toggle_pause" },
			}
		))
	end
	table.insert(right_items, ui.button(t("queue.btn_refresh"), {
		keys = { "r" },
		size = "sm",
		busy = state.loading,
		actions = { click = "refresh" },
	}))

	return ui.node("row", { key = "toolbar", role = "omq-toolbar", gap = "sm", justify = "between" }, {
		ui.node("row", { key = "tb-left", gap = "sm", align = "center" }, left_items),
		ui.node("row", { key = "tb-right", gap = "xs", align = "center" }, right_items),
	})
end

local function build_stats_bar(snap: QueueSnapshot): Node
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
			ui.node("row", { key = "init-btns", gap = "sm" }, {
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

local function build_todo_table(state: QueueBlockState, snap: QueueSnapshot): Node
	local entries = ordered_todo_entries(snap)
	local cols: { Col } = {
		{ id = "id", head = t("queue.col_id"), mono = true },
		{ id = "title", head = t("queue.col_task_title"), grow = 2 },
		{ id = "link", head = t("queue.col_task_link"), priority = 1 },
		{ id = "status", head = t("queue.col_status") },
	}
	local rows: { { Cell } | TableRow } = {}
	for _, entry in entries do
		if entry.kind == "task" and entry.task then
			local task = entry.task
			local tone = todo_status_tone(task.status)
			local link_parts: { string } = {}
			if type(task.assigned_branch) == "string" and task.assigned_branch ~= "" then
				table.insert(link_parts, task.assigned_branch)
			end
			if task.merge_request_id ~= nil then
				table.insert(link_parts, "#MR" .. tostring(task.merge_request_id))
			end
			local link_txt = if #link_parts > 0 then table.concat(link_parts, " · ") else "-"
			table.insert(rows, {
				id = "todo:" .. entry.key,
				title = task.title,
				cells = {
					"[T" .. tostring(task.id) .. "]",
					{ text = task.title, dot = tone },
					link_txt,
					{ badge = { text = todo_status_label(task.status), tone = tone } },
				},
			})
		elseif entry.kind == "card" and entry.card then
			local card = entry.card
			table.insert(rows, {
				id = "todo:" .. entry.key,
				title = card.title,
				cells = {
					"L" .. tostring(card.line_no),
					{ text = card.title, dot = "info" },
					card.column,
					{ badge = { text = todo_status_label("UNTRACKED"), tone = "info" } },
				},
			})
		end
	end

	local sel_row = if state.selected_todo_key then ("todo:" .. state.selected_todo_key) else nil
	local tbl = ui.table(cols, rows, {
		selectable = true,
		selected = sel_row,
		empty = t("queue.empty_todo"),
	})

	if snap.todo and type(snap.todo.tracked_warning) == "string" and snap.todo.tracked_warning ~= "" then
		return ui.node("col", { key = "todo-table-wrap", gap = "xs" }, {
			ui.node("row", { key = "todo-warn-banner", role = "omq-todo-banner" }, {
				ui.card(t("queue.todo_tracked_warning_title"), {
					ui.text(snap.todo.tracked_warning),
				}, { icon = "alert", tone = "error" }),
			}),
			tbl,
		})
	end

	return tbl
end

local function build_left_pane(state: QueueBlockState, snap: QueueSnapshot): Node
	local c = snap.counts
	local active_cnt = if c then c.active else 0
	local total_cnt = if c then c.total else 0
	local todo_cnt = #ordered_todo_entries(snap)
	local peers_cnt = if c then c.worktrees else 0

	local tab_bar = ui.node("row", { key = "tabs", role = "omq-tabs", gap = "xs" }, {
		ui.button(t("queue.filter_active", { count = active_cnt }), {
			keys = { "1" },
			size = "sm",
			on = (state.tab == "active"),
			variant = if state.tab == "active" then "primary" else "default",
			actions = { click = "tab=active" },
		}),
		ui.button(t("queue.filter_all", { count = total_cnt }), {
			keys = { "2" },
			size = "sm",
			on = (state.tab == "all"),
			variant = if state.tab == "all" then "primary" else "default",
			actions = { click = "tab=all" },
		}),
		ui.button(t("queue.filter_todo", { count = todo_cnt }), {
			keys = { "3" },
			size = "sm",
			on = (state.tab == "todo"),
			variant = if state.tab == "todo" then "primary" else "default",
			actions = { click = "tab=todo" },
		}),
		ui.button(t("queue.filter_peers", { count = peers_cnt }), {
			keys = { "4" },
			size = "sm",
			on = (state.tab == "peers"),
			variant = if state.tab == "peers" then "primary" else "default",
			actions = { click = "tab=peers" },
		}),
	})

	local content_node: Node
	if state.tab == "todo" then
		content_node = build_todo_table(state, snap)
	elseif state.tab == "peers" then
		local cols: { Col } = {
			{ id = "branch", head = t("queue.col_branch"), grow = 2 },
			{ id = "role", head = t("queue.col_role"), priority = 1 },
			{ id = "sha", head = t("queue.col_sha"), mono = true },
			{ id = "dispatch", head = t("queue.col_dispatchable"), priority = 1 },
			{ id = "state", head = t("queue.col_status") },
		}
		local rows: { { Cell } | TableRow } = {}
		for _, p in (snap.peers or {}) do
			local st_txt = if p.online
				then t("queue.peer_online", { pid = tostring(p.omp_pid or 0) })
				else t("queue.peer_offline")
			local st_tone = if p.online then "success" else "muted"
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
					{ text = p.branch, icon = "branch", tone = if p.role == "main" then "accent" else "info" },
					if p.role == "main" then t("queue.peer_role_main") else t("queue.peer_role_dev"),
					p.short_sha,
					disp_cell,
					{ badge = { text = st_txt, tone = st_tone } },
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
			{ id = "id", head = t("queue.col_id"), mono = true },
			{ id = "branch", head = t("queue.col_branch"), grow = 2 },
			{ id = "sha", head = t("queue.col_sha"), mono = true },
			{ id = "round", head = t("queue.col_round"), align = "center", mono = true, priority = 1 },
			{ id = "status", head = t("queue.col_status") },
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
					{ text = r.source_branch, dot = tone },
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

	return ui.node("col", { key = "left-pane", role = "omq-left-pane", grow = 1 }, {
		tab_bar,
		ui.node("scroll", { key = "left-scroll", role = "omq-scroll", grow = 1 }, {
			content_node,
		}),
	})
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

local function build_todo_detail(state: QueueBlockState, snap: QueueSnapshot): Node
	local entry = find_selected_todo(state)
	if not entry then
		return ui.node("col", { key = "right-todo-empty", role = "omq-right-pane", grow = 1 }, {
			ui.node("empty", {
				icon = "branch",
				title = t("queue.todo_head"),
				text = t("queue.todo_detail_none"),
			}),
		})
	end

	local board_summary = build_todo_board_summary(snap)

	if entry.kind == "card" and entry.card then
		local card = entry.card
		local card_title = tostring(card.title or "")
		local card_col = if type(card.column) == "string" and card.column ~= "" then card.column else "-"
		local head_bar = ui.node("row", { key = "todo-card-head", role = "omq-detail-head", justify = "between", align = "center" }, {
			ui.node("row", { key = "tch-left", role = "omq-task-badges", gap = "sm", align = "center" }, {
				ui.node("text", {
					spans = {
						ui.span("L" .. tostring(card.line_no) .. "  ", "mono accent"),
						ui.span(card_title, "strong"),
					},
					wrap = "none",
				}),
				ui.badge(todo_status_label("UNTRACKED"), "info"),
			}),
			ui.node("row", { key = "tch-acts", gap = "xs", align = "center" }, {
				ui.button(t("queue.btn_todo_assign"), {
					keys = { "g" },
					size = "sm",
					variant = "primary",
					busy = state.busy_op,
					actions = { click = "todo_assign" },
				}),
				ui.button(t("queue.btn_todo_sync"), {
					size = "sm",
					busy = state.busy_op,
					actions = { click = "todo_sync" },
				}),
			}),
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

		return ui.node("col", { key = "right-todo-card", role = "omq-right-pane", grow = 1 }, {
			head_bar,
			ui.node("scroll", { key = "right-scroll", role = "omq-scroll", grow = 1 }, {
				ui.node("col", { key = "todo-detail-stack", gap = "sm" }, sections),
			}),
		})
	end

	local task = entry.task
	if not task then
		return ui.node("col", { key = "right-todo-nil", role = "omq-right-pane", grow = 1 }, {})
	end

	local left_badges: { Node } = {
		ui.node("text", {
			spans = {
				ui.span("[T" .. tostring(task.id) .. "]  ", "mono accent"),
				ui.span(task.title, "strong"),
			},
			wrap = "none",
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
		ui.node("row", { key = "tth-acts", gap = "xs", align = "center" }, acts),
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

	return ui.node("col", { key = "right-todo-task", role = "omq-right-pane", grow = 1 }, {
		head_bar,
		ui.node("scroll", { key = "right-scroll", role = "omq-scroll", grow = 1 }, {
			ui.node("col", { key = "todo-detail-stack", gap = "sm" }, sections),
		}),
	})
end

local function build_peer_detail(state: QueueBlockState, snap: QueueSnapshot): Node
	local sel_peer: PeerItem? = nil
	for _, p in (snap.peers or {}) do
		if p.worktree_key == state.selected_peer_key then
			sel_peer = p
			break
		end
	end
	if not sel_peer then
		return ui.node("col", { key = "right-empty", role = "omq-right-pane", grow = 1 }, {
			ui.node("empty", { icon = "branch", title = t("queue.peers_head"), text = t("queue.detail_none") }),
		})
	end

	local peer_acts: { Node } = {
		ui.button(t("queue.btn_focus_pane"), {
			keys = { "enter" },
			size = "sm",
			variant = "primary",
			actions = { click = "focus_peer=" .. sel_peer.worktree_path },
		}),
		ui.button(t("queue.btn_open_diff"), {
			keys = { "d" },
			size = "sm",
			actions = { click = "diff_peer=" .. sel_peer.worktree_path },
		}),
	}
	if sel_peer.role ~= "main" and type(sel_peer.branch) == "string" and sel_peer.branch ~= "" and sel_peer.branch ~= "(detached)" then
		table.insert(peer_acts, ui.button(t("queue.btn_rework"), {
			size = "sm",
			busy = state.busy_op,
			actions = { click = "rework_peer=" .. sel_peer.branch },
		}))
	end

	local head_bar = ui.node("row", { key = "peer-head", role = "omq-detail-head", justify = "between", align = "center" }, {
		ui.node("text", {
			spans = {
				ui.span(sel_peer.branch, "strong accent"),
				ui.span("  " .. sel_peer.short_sha, "mono muted"),
			},
		}),
		ui.node("row", { key = "peer-acts", gap = "xs" }, peer_acts),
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
		{ t("queue.kv_source"), ui.span(sel_peer.worktree_path, "mono") },
		{ t("queue.kv_role"), if sel_peer.role == "main" then t("queue.peer_role_main") else t("queue.peer_role_dev") },
		{
			t("queue.kv_worktree_state"),
			if sel_peer.dirty then ui.span(t("queue.peer_dirty"), "warning") else ui.span(t("queue.peer_clean"), "success"),
		},
		{
			t("queue.kv_omp_instance"),
			if sel_peer.online
				then t("queue.peer_online", { pid = tostring(sel_peer.omp_pid or 0) })
				else t("queue.peer_offline"),
		},
		{ t("queue.kv_dispatchable"), dispatch_span },
	}

	return ui.node("col", { key = "right-peer", role = "omq-right-pane", grow = 1 }, {
		head_bar,
		ui.node("scroll", { key = "right-scroll", role = "omq-scroll", grow = 1 }, {
			ui.col({
				ui.kv(kv_rows),
			}),
		}),
	})
end

local function build_right_pane(state: QueueBlockState, snap: QueueSnapshot): Node
	if state.tab == "todo" then
		return build_todo_detail(state, snap)
	end
	if state.tab == "peers" then
		return build_peer_detail(state, snap)
	end

	local req = find_selected_request(state)
	if not req then
		return ui.node("col", { key = "right-empty", role = "omq-right-pane", grow = 1 }, {
			ui.node("empty", {
				icon = "branch",
				title = t("queue.detail_none"),
				text = t("queue.empty_active"),
			}),
		})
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
	if req.status == "REJECTED" or req.status == "REVIEWING" then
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
			wrap = "none",
		}),
		ui.badge(status_label(req.status), status_tone(req.status)),
	}
	if req.todo_task_id ~= nil then
		table.insert(head_left_nodes, ui.badge("[T" .. tostring(req.todo_task_id) .. "]", "info"))
	end

	local head_bar = ui.node("row", { key = "detail-head", role = "omq-detail-head", justify = "between", align = "center" }, {
		ui.node("row", { key = "dh-left", role = "omq-task-badges", gap = "sm", align = "center" }, head_left_nodes),
		ui.node("row", { key = "dh-acts", gap = "xs", align = "center" }, action_btns),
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

	local sections: { Node } = {
		ui.kv(kv_items),
	}

	if req.sensitive_hits and #req.sensitive_hits > 0 then
		local sens_items: { Item } = {}
		for _, sp in req.sensitive_hits do
			table.insert(sens_items, { icon = "alert", label = sp, tone = "error" })
		end
		table.insert(sections, ui.card(t("queue.kv_sensitive"), {
			ui.list(sens_items),
		}, { icon = "alert", tone = "error" }))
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

	return ui.node("col", { key = "right-pane", role = "omq-right-pane", grow = 1 }, {
		head_bar,
		ui.node("scroll", { key = "right-scroll", role = "omq-scroll", grow = 1 }, {
			ui.node("col", { key = "detail-stack", gap = "sm" }, sections),
		}),
	})
end

local function build_dock(): Node
	local hint = ui.node("row", { key = "dock", justify = "between" }, {
		ui.node("text", {
			spans = {
				ui.span("j/k", "key"), ui.span(" " .. t("queue.hint_nav") .. "  ", "muted"),
				ui.span("Enter", "key"), ui.span(" " .. t("queue.hint_focus") .. "  ", "muted"),
				ui.span("d", "key"), ui.span(" " .. t("queue.hint_diff") .. "  ", "muted"),
				ui.span("a/x", "key"), ui.span(" " .. t("queue.hint_approve") .. "  ", "muted"),
				ui.span("u", "key"), ui.span(" " .. t("queue.hint_requeue") .. "  ", "muted"),
				ui.span("n", "key"), ui.span(" " .. t("queue.hint_todo_add") .. "  ", "muted"),
				ui.span("g", "key"), ui.span(" " .. t("queue.hint_todo_assign") .. "  ", "muted"),
				ui.span("t", "key"), ui.span(" " .. t("queue.hint_todo_auto") .. "  ", "muted"),
				ui.span("p", "key"), ui.span(" " .. t("queue.hint_pause") .. "  ", "muted"),
				ui.span("1-4", "key"), ui.span(" " .. t("queue.hint_tab") .. "  ", "muted"),
				ui.span("r", "key"), ui.span(" " .. t("queue.hint_refresh") .. "  ", "muted"),
				ui.span("q", "key"), ui.span(" " .. t("queue.hint_close"), "muted"),
			},
			wrap = "none",
		}),
		ui.node("text", {
			spans = { ui.span("SQLite WAL · Zero-Daemon", "dim") },
			wrap = "none",
		}),
	})
	return ui.node("col", { key = "dock-wrap" }, { hint })
end

local function move_selection(state: QueueBlockState, delta: number): boolean
	local snap = state.snap
	if not snap or not snap.initialized then
		return false
	end
	if state.tab == "todo" then
		local entries = ordered_todo_entries(snap)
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
		for _, p in (snap.peers or {}) do
			if p.worktree_key == state.selected_peer_key then
				return p.worktree_path
			end
		end
		return nil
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

local function trigger_toggle_auto(state: QueueBlockState): boolean
	if not state.snap or not state.snap.initialized then
		return false
	end
	local auto_on = if state.snap.todo then (state.snap.todo.auto_dispatch == true) else false
	local flag = if auto_on then "--off" else "--on"
	execute_block_op(
		state,
		{ "todo", "auto", flag },
		if auto_on then t("queue.toast_auto_off") else t("queue.toast_auto_on"),
		true
	)
	return true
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
						icon = "alert",
						title = t("queue.toast_op_failed"),
						text = state.error_msg,
					}),
				}),
				dock = build_dock(),
			}
		end

		if not snap then
			return {
				main = ui.node("col", { key = "load-root", role = "omq-root", gap = "sm", grow = 1 }, {
					build_toolbar(state),
					ui.progress(nil, t("queue.loading")),
				}),
				dock = build_dock(),
			}
		end

		if not snap.initialized then
			return {
				main = ui.node("col", { key = "uninit-root", role = "omq-root", grow = 1 }, {
					build_toolbar(state),
					build_onboarding(state),
				}),
				dock = build_dock(),
			}
		end

		local split = ui.node("split", {
			key = "queue-split",
			variant = "hairline",
			sizes = state.sizes,
			min = { "30ch", "38ch" },
			grow = 1,
		}, {
			build_left_pane(state, snap),
			build_right_pane(state, snap),
		})

		return {
			main = ui.node("col", { key = "root", role = "omq-root", grow = 1 }, {
				build_toolbar(state),
				build_stats_bar(snap),
				split,
			}),
			dock = build_dock(),
		}
	end,

	event = function(state: QueueBlockState, ev: UiEvent, cx: BlockCx)
		if ev.ev == "change" and ev.id == "main.queue-split" and type(ev.value) == "table" and #ev.value == 2 then
			state.sizes = ev.value
			set_pref_sizes(ev.value)
			return
		end

		if (ev.ev == "select" or ev.ev == "activate") and type(ev.item) == "string" then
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
			elseif string.sub(ev.item, 1, 5) == "todo:" then
				state.selected_todo_key = string.sub(ev.item, 6)
				if ev.ev == "activate" then
					local wt = current_target_worktree(state)
					if wt then
						cx:open("tern-omp-merge:focus?cwd=" .. url_encode(wt), { window = ev.window })
					else
						trigger_todo_assign(state, cx, ev.window)
					end
				end
			elseif string.sub(ev.item, 1, 5) == "peer:" then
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
		if act == "refresh" then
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
		elseif act == "toggle_auto" then
			trigger_toggle_auto(state)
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
		elseif act == "tab" and type(val) == "string" then
			if val == "active" or val == "all" or val == "todo" or val == "peers" then
				state.tab = val
				sync_selection(state)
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
			local req = find_selected_request(state)
			if req and (req.status == "REJECTED" or req.status == "REVIEWING") then
				execute_block_op(
					state,
					{ "requeue", "--id", tostring(req.id), "--expected-head=" .. req.head_sha },
					t("queue.toast_requeued", { id = tostring(req.id) }),
					false
				)
			end
		end
	end,

	key = function(state: QueueBlockState, key: Key, cx: BlockCx): boolean?
		if key.ctrl or key.alt or key.meta then
			return false
		end
		local k = key.name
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
		elseif k == "t" then
			return trigger_toggle_auto(state)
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
				local req = find_selected_request(state)
				if req and (req.status == "REJECTED" or req.status == "REVIEWING") then
					execute_block_op(
						state,
						{ "requeue", "--id", tostring(req.id), "--expected-head=" .. req.head_sha },
						t("queue.toast_requeued", { id = tostring(req.id) }),
						false
					)
					return true
				end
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
			then { text = f.path, icon = "alert", tone = "error" }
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
			}, { icon = "alert", tone = "warning" }))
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
						icon = "alert",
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
