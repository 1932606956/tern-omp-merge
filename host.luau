--!strict
-- OMP Merge Queue — Tern Host Runtime:
-- 1. Offers statusbar widget `omp-merge/queue` with 4ms pure memory render & quick action hover card.
-- 2. Defines native Chinese split-view block `omp-merge.queue` for serial review/merge queue observability & human gate controls.
-- 3. Calls `scripts/merge_queue_cli.py` via Python 3.12 stdlib `sqlite3` (zero daemon, WAL + BEGIN IMMEDIATE).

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
}

type MergeRequestItem = {
	id: number,
	source_branch: string,
	source_worktree: string,
	target_branch: string,
	head_sha: string,
	short_sha: string,
	base_sha: string,
	status: string,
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
	error: string?,
}

type QueueBlockState = {
	cx: BlockCx,
	cwd: string,
	tab: string, -- "active" | "all" | "peers"
	selected_id: number?,
	selected_peer_key: string?,
	sizes: { number },
	snap: QueueSnapshot?,
	loading: boolean,
	busy_op: boolean,
	error_msg: string?,
}

-- ==========================================================================
-- Paths, Helpers & Python Discovery
-- ==========================================================================

local KV_SPLIT_SIZES = "pref_queue_split_sizes"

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

local function build_diff_href(state: QueueBlockState, worktree_path: string): string
	local href = "tern-omp-merge:diff?cwd=" .. url_encode(worktree_path)
	local snap = state.snap
	if snap and type(snap.diff_block) == "string" and snap.diff_block ~= "" then
		href = href .. "&block=" .. url_encode(snap.diff_block)
	end
	return href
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
local snapshots_by_dir: { [string]: QueueSnapshot } = {}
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
	local snap = state.snap
	if not snap or not snap.requests or state.selected_id == nil then
		return nil
	end
	for _, r in snap.requests do
		if r.id == state.selected_id then
			return r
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
end

local function run_cli(cwd: string, cli_args: { string }, cb: (ok: boolean, data: any, err: string?) -> ())
	local py = resolve_python_exe()
	local argv: { string } = { py, "-B", "-E", cli_script_path(), "--cwd", cwd, "--json" }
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
	if snap.peers then
		for _, p in snap.peers do
			snapshots_by_dir[norm_key(p.worktree_path)] = snap
		end
	end

	if active_widget_cwd == "" or norm_key(active_widget_cwd) == dkey or snap.initialized then
		active_widget_cwd = cwd
		active_snapshot = snap
	end

	prune_dead_blocks()
	for _, bstate in running_blocks do
		local bkey = norm_key(bstate.cwd)
		local match = (bkey == dkey)
		if not match and bstate.snap and bstate.snap.common_dir and snap.common_dir then
			match = (norm_key(bstate.snap.common_dir) == norm_key(snap.common_dir))
		end
		if not match and snap.peers then
			for _, p in snap.peers do
				if norm_key(p.worktree_path) == bkey then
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
			pcall(function()
				bstate.cx:render()
			end)
		end
	end

	pcall(tern.chrome.refresh)
	ensure_poll_loop()
end

local function refresh_dir(cwd: string, on_done: ((snap: QueueSnapshot?, err: string?) -> ())?)
	if cwd == "" then
		if on_done then
			on_done(nil, "empty cwd")
		end
		return
	end
	run_cli(cwd, { "status", "--limit", "60" }, function(ok, data, err)
		if not ok or type(data) ~= "table" then
			if on_done then
				on_done(nil, err)
			end
			return
		end
		local snap = data :: QueueSnapshot
		broadcast_snapshot(cwd, snap)
		if on_done then
			on_done(snap, nil)
		end
	end)
end

ensure_poll_loop = function()
	if poll_timer_active then
		return
	end
	prune_dead_blocks()
	local has_blocks = next(running_blocks) ~= nil
	local has_init_widget = (active_snapshot ~= nil and active_snapshot.initialized == true and active_widget_cwd ~= "")
	if not has_blocks and not has_init_widget then
		return
	end
	poll_timer_active = true
	tern.timer(3000, function()
		poll_timer_active = false
		prune_dead_blocks()
		local target_cwd = ""
		for _, bstate in running_blocks do
			target_cwd = bstate.cwd
			break
		end
		if target_cwd == "" and active_snapshot and active_snapshot.initialized then
			target_cwd = active_widget_cwd
		end
		if target_cwd == "" then
			return
		end
		if poll_in_flight then
			ensure_poll_loop()
			return
		end
		poll_in_flight = true
		refresh_dir(target_cwd, function()
			poll_in_flight = false
			ensure_poll_loop()
		end)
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
					{ id = "approve:" .. tostring(r.id), label = t("widget.card_btn_approve") },
					{ id = "reject:" .. tostring(r.id), label = t("widget.card_btn_reject") },
				}
			end
			table.insert(rows, {
				id = "req_" .. tostring(r.id),
				label = string.format("#%d %s", r.id, r.source_branch),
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
			return string.format("合入队列 (%d工作树)", wt_cnt), "branch", "info"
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

local function build_uninit_widget_card(snap: QueueSnapshot): { WidgetCardRow }
	local wt_cnt = if snap.worktrees then #snap.worktrees else 1
	return {
		{
			id = "uninit_ctrl",
			label = snap.repo_name or t("widget.card_heading"),
			text = string.format("尚未初始化 (%d 个工作树)", wt_cnt),
			tone = "muted",
			actions = {
				{ id = "init_default", label = "一键初始化" },
				{ id = "init_gate", label = "构建门禁预设" },
			},
		},
	}
end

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

tern.on("widget_action", function(ev: WidgetActionEvent, cx: EffectCx)
	if ev.widget ~= "queue" or active_widget_cwd == "" then
		return
	end
	local act = ev.act
	if act == "init_default" then
		run_cli(active_widget_cwd, { "init" }, function(ok, _, err)
			if ok then
				cx:toast("success", t("queue.toast_inited"))
				refresh_dir(active_widget_cwd, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	elseif act == "init_gate" then
		run_cli(active_widget_cwd, { "init", "--verify-cmd", "cmake --build build --config Release" }, function(ok, _, err)
			if ok then
				cx:toast("success", t("queue.toast_inited"))
				refresh_dir(active_widget_cwd, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	elseif act == "pause" then
		run_cli(active_widget_cwd, { "pause" }, function(ok, _, err)
			if ok then
				cx:toast("info", t("queue.toast_paused"))
				refresh_dir(active_widget_cwd, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	elseif act == "resume" then
		run_cli(active_widget_cwd, { "resume" }, function(ok, _, err)
			if ok then
				cx:toast("success", t("queue.toast_resumed"))
				refresh_dir(active_widget_cwd, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	elseif act == "refresh" then
		refresh_dir(active_widget_cwd, nil)
	elseif string.sub(act, 1, 8) == "approve:" then
		local id_str = string.sub(act, 9)
		run_cli(active_widget_cwd, { "approve", "--id", id_str }, function(ok, _, err)
			if ok then
				cx:toast("success", t("queue.toast_approved", { id = id_str }))
				refresh_dir(active_widget_cwd, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	elseif string.sub(act, 1, 7) == "reject:" then
		local id_str = string.sub(act, 8)
		run_cli(active_widget_cwd, { "reject", "--id", id_str }, function(ok, _, err)
			if ok then
				cx:toast("info", t("queue.toast_rejected", { id = id_str }))
				refresh_dir(active_widget_cwd, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	end
end)

-- ==========================================================================
-- Host Hooks & Window Messages
-- ==========================================================================

tern.on("cwd", function(ev: CwdEvent, _cx: EffectCx)
	if ev.path and ev.path ~= "" then
		active_widget_cwd = ev.path
		refresh_dir(ev.path, nil)
	end
end)

tern.on("command_finished", function(ev: CommandFinishedEvent, _cx: EffectCx)
	if active_widget_cwd ~= "" and (string.find(ev.line, "git ", 1, true) or string.find(ev.line, "omp", 1, true) or string.find(ev.line, "cmake ", 1, true)) then
		refresh_dir(active_widget_cwd, nil)
	end
end)

tern.on("message", function(ev: HostMessage, cx: EffectCx): any
	local data = ev.data
	if type(data) ~= "table" then
		return nil
	end
	if data.kind == "focus_cwd" and type(data.cwd) == "string" and data.cwd ~= "" then
		active_widget_cwd = data.cwd
		local cached = snapshots_by_dir[norm_key(data.cwd)]
		if cached then
			active_snapshot = cached
			pcall(tern.chrome.refresh)
		end
		refresh_dir(data.cwd, function(snap, _)
			local text, icon, tone = compute_status_chip(snap)
			pcall(function()
				ev:reply({
					ok = true,
					is_git = if snap then snap.is_git else false,
					text = text,
					icon = icon,
					tone = tone,
				})
			end)
		end)
		return nil
	elseif data.kind == "toggle_pause" then
		local cwd = if type(data.cwd) == "string" and data.cwd ~= "" then data.cwd else active_widget_cwd
		if cwd == "" then
			return { ok = false, error = "no active repository" }
		end
		local snap = snapshots_by_dir[norm_key(cwd)] or active_snapshot
		local is_paused = if snap and snap.meta then snap.meta.paused else false
		local subcmd = if is_paused then "resume" else "pause"
		run_cli(cwd, { subcmd }, function(ok, _, err)
			if ok then
				cx:toast("info", if is_paused then t("queue.toast_resumed") else t("queue.toast_paused"))
				refresh_dir(cwd, nil)
			else
				cx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
		return { ok = true }
	end
	return nil
end)

-- ==========================================================================
-- Block UI Builders (`omp-merge.queue`)
-- ==========================================================================

local function execute_block_op(state: QueueBlockState, args: { string }, ok_toast: string?)
	if state.busy_op then
		return
	end
	state.busy_op = true
	state.cx:render()
	run_cli(state.cwd, args, function(ok, _, err)
		state.busy_op = false
		if not ok then
			state.cx:toast("error", t("queue.toast_op_failed"), err)
			state.cx:render()
			return
		end
		if ok_toast and ok_toast ~= "" then
			state.cx:toast("success", ok_toast)
		end
		refresh_dir(state.cwd, function()
			state.cx:render()
		end)
	end)
end

local function build_toolbar(state: QueueBlockState): Node
	local snap = state.snap
	local repo_name = if snap and snap.repo_name and snap.repo_name ~= ""
		then snap.repo_name
		else repo_short_name(state.cwd)
	local target_br = if snap and snap.meta then snap.meta.target_branch else "main"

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
		if snap.meta.verify_cmd ~= "" then
			table.insert(left_items, ui.badge(snap.meta.verify_cmd, "muted"))
		end
	end

	local right_items: { Node } = {}
	if snap and snap.initialized and snap.meta then
		table.insert(right_items, ui.button(
			if snap.meta.paused then t("queue.btn_resume") else t("queue.btn_pause"),
			{
				keys = { "p" },
				variant = if snap.meta.paused then "primary" else "default",
				busy = state.busy_op,
				actions = { click = "toggle_pause" },
			}
		))
	end
	table.insert(right_items, ui.button(t("queue.btn_refresh"), {
		keys = { "r" },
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

local function build_left_pane(state: QueueBlockState, snap: QueueSnapshot): Node
	local c = snap.counts
	local active_cnt = if c then c.active else 0
	local total_cnt = if c then c.total else 0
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
		ui.button(t("queue.filter_peers", { count = peers_cnt }), {
			keys = { "3" },
			size = "sm",
			on = (state.tab == "peers"),
			variant = if state.tab == "peers" then "primary" else "default",
			actions = { click = "tab=peers" },
		}),
	})

	local content_node: Node
	if state.tab == "peers" then
		local cols: { Col } = {
			{ id = "branch", head = t("queue.col_branch"), grow = 2 },
			{ id = "role", head = "角色", priority = 1 },
			{ id = "sha", head = t("queue.col_sha"), mono = true },
			{ id = "state", head = t("queue.col_status") },
		}
		local rows: { { Cell } | TableRow } = {}
		for _, p in (snap.peers or {}) do
			local st_txt = if p.online
				then t("queue.peer_online", { pid = tostring(p.omp_pid or 0) })
				else t("queue.peer_offline")
			local st_tone = if p.online then "success" else "muted"
			table.insert(rows, {
				id = "peer:" .. p.worktree_key,
				title = p.worktree_path,
				cells = {
					{ text = p.branch, icon = "branch", tone = if p.role == "main" then "accent" else "info" },
					if p.role == "main" then t("queue.peer_role_main") else t("queue.peer_role_dev"),
					p.short_sha,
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
			table.insert(rows, {
				id = "req:" .. tostring(r.id),
				title = r.summary,
				cells = {
					"#" .. tostring(r.id),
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
	local head_bar = ui.node("row", { key = "peer-head", role = "omq-detail-head", justify = "between", align = "center" }, {
		ui.node("text", {
			spans = {
				ui.span(sel_peer.branch, "strong accent"),
				ui.span("  " .. sel_peer.short_sha, "mono muted"),
			},
		}),
		ui.node("row", { key = "peer-acts", gap = "xs" }, {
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
		}),
	})

	local kv_rows: { { Spans } } = {
		{ t("queue.kv_source"), ui.span(sel_peer.worktree_path, "mono") },
		{ "角色", if sel_peer.role == "main" then t("queue.peer_role_main") else t("queue.peer_role_dev") },
		{ "工作区状态", if sel_peer.dirty then ui.span(t("queue.peer_dirty"), "warning") else ui.span(t("queue.peer_clean"), "success") },
		{ "OMP 实例", if sel_peer.online then t("queue.peer_online", { pid = tostring(sel_peer.omp_pid or 0) }) else t("queue.peer_offline") },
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
	if req.status ~= "MERGED" and req.status ~= "REJECTED" and req.status ~= "SUPERSEDED" then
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

	local head_bar = ui.node("row", { key = "detail-head", role = "omq-detail-head", justify = "between", align = "center" }, {
		ui.node("row", { key = "dh-left", gap = "sm", align = "center" }, {
			ui.node("text", {
				spans = {
					ui.span(t("queue.detail_head", { id = req.id, branch = req.source_branch }), "strong"),
				},
				wrap = "none",
			}),
			ui.badge(status_label(req.status), status_tone(req.status)),
		}),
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
		{ t("queue.kv_round"), string.format("第 %d / %d 轮", req.round, req.max_rounds) },
		{ t("queue.kv_conflict"), conflict_span },
		{ t("queue.kv_verify_cmd"), ui.span(verify_cmd, "mono") },
	}
	if req.merged_sha ~= "" then
		table.insert(kv_items, { "合入后提交", ui.span(req.merged_sha, "mono success") })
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
				ui.span("p", "key"), ui.span(" " .. t("queue.hint_pause") .. "  ", "muted"),
				ui.span("1/2/3", "key"), ui.span(" " .. t("queue.hint_tab") .. "  ", "muted"),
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

-- ==========================================================================
-- Block Registration (`omp-merge.queue`)
-- ==========================================================================

tern.block.define("queue", {
	font = "sans",

	init = function(cx: BlockCx, args: { string }, saved: any): QueueBlockState
		local cwd = (args and args[1] and args[1] ~= "" and args[1]) or cx.cwd or "."
		local saved_tab = if type(saved) == "table" and (saved.tab == "active" or saved.tab == "all" or saved.tab == "peers")
			then saved.tab
			else "active"
		local saved_sizes = if type(saved) == "table" and type(saved.sizes) == "table" and #saved.sizes == 2
			then saved.sizes
			else nil

		local state: QueueBlockState = {
			cx = cx,
			cwd = cwd,
			tab = saved_tab,
			selected_id = nil,
			selected_peer_key = nil,
			sizes = get_pref_sizes(saved_sizes),
			snap = snapshots_by_dir[norm_key(cwd)],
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
				pcall(function()
					cx:render()
				end)
			end
		end)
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
		if state.error_msg and state.error_msg ~= "" and not snap then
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
					ui.progress(nil, "正在读取合入队列状态…"),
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
			refresh_dir(state.cwd, function()
				state.loading = false
				cx:render()
			end)
		elseif act == "init_default" then
			execute_block_op(state, { "init" }, t("queue.toast_inited"))
		elseif act == "init_gate" then
			execute_block_op(
				state,
				{ "init", "--verify-cmd", "cmake --build build --config Release" },
				t("queue.toast_inited")
			)
		elseif act == "toggle_pause" then
			local is_paused = if state.snap and state.snap.meta then state.snap.meta.paused else false
			execute_block_op(
				state,
				{ if is_paused then "resume" else "pause" },
				if is_paused then t("queue.toast_resumed") else t("queue.toast_paused")
			)
		elseif act == "tab" and type(val) == "string" then
			if val == "active" or val == "all" or val == "peers" then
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
				cx:open(build_diff_href(state, req.source_worktree), { window = ev.window })
			end
		elseif act == "focus_peer" and type(val) == "string" then
			cx:open("tern-omp-merge:focus?cwd=" .. url_encode(val), { window = ev.window })
		elseif act == "diff_peer" and type(val) == "string" then
			cx:open(build_diff_href(state, val), { window = ev.window })
		elseif act == "approve_req" then
			local req = find_selected_request(state)
			if req then
				execute_block_op(
					state,
					{ "approve", "--id", tostring(req.id) },
					t("queue.toast_approved", { id = tostring(req.id) })
				)
			end
		elseif act == "reject_req" then
			local req = find_selected_request(state)
			if req then
				execute_block_op(
					state,
					{ "reject", "--id", tostring(req.id) },
					t("queue.toast_rejected", { id = tostring(req.id) })
				)
			end
		elseif act == "requeue_req" then
			local req = find_selected_request(state)
			if req then
				execute_block_op(
					state,
					{ "requeue", "--id", tostring(req.id) },
					t("queue.toast_requeued", { id = tostring(req.id) })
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
			if state.tab == "peers" then
				return false
			end
			state.tab = "peers"
			sync_selection(state)
			return true
		elseif k == "r" or k == "f5" then
			state.loading = true
			refresh_dir(state.cwd, function()
				state.loading = false
				cx:render()
			end)
			return true
		elseif k == "p" then
			if state.snap and state.snap.initialized then
				local is_paused = if state.snap.meta then state.snap.meta.paused else false
				execute_block_op(
					state,
					{ if is_paused then "resume" else "pause" },
					if is_paused then t("queue.toast_resumed") else t("queue.toast_paused")
				)
				return true
			end
			return false
		elseif k == "a" then
			local req = find_selected_request(state)
			if req and (req.status == "BLOCKED_HUMAN" or req.status == "CHANGES_REQUESTED") then
				execute_block_op(
					state,
					{ "approve", "--id", tostring(req.id) },
					t("queue.toast_approved", { id = tostring(req.id) })
				)
				return true
			end
			return false
		elseif k == "x" then
			local req = find_selected_request(state)
			if req and req.status ~= "MERGED" and req.status ~= "REJECTED" and req.status ~= "SUPERSEDED" then
				execute_block_op(
					state,
					{ "reject", "--id", tostring(req.id) },
					t("queue.toast_rejected", { id = tostring(req.id) })
				)
				return true
			end
			return false
		elseif k == "u" then
			local req = find_selected_request(state)
			if req and (req.status == "REJECTED" or req.status == "REVIEWING") then
				execute_block_op(
					state,
					{ "requeue", "--id", tostring(req.id) },
					t("queue.toast_requeued", { id = tostring(req.id) })
				)
				return true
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
			local wt = current_target_worktree(state)
			if wt then
				cx:open(build_diff_href(state, wt))
				return true
			end
			return false
		elseif k == "q" or k == "escape" then
			cx:open("tern-omp-merge:close")
			return false
		end
		return false
	end,
})
