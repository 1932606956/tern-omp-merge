--!strict
-- OMP Merge Queue — Tern Window Runtime:
-- 1. Palette commands & Ctrl+Alt+Shift+Q shortcut to open/toggle `omp-merge.queue` (glimpse or side split).
-- 2. Tracks active pane cwd & agent turn completions (`window_start`, `focus`, `cwd`, `agent_finished`) to keep statusbar widget live.
-- 3. Claims `tern-omp-merge:` links from the block/widget card to focus worktree panes, open diff views, or bridge `prompt_op` user inputs to Host.

local t = tern.i18n.t

local BLOCK_KIND = "omp-merge.queue"
local DIFF_BLOCK_KIND = "omp-merge.diff"

-- ==========================================================================
-- Helpers
-- ==========================================================================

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

local function trim(s: string): string
	return (string.match(s, "^%s*(.-)%s*$") or "")
end

local function url_decode(s: string): string
	local plus_fixed = string.gsub(s, "%+", " ")
	return (string.gsub(plus_fixed, "%%(%x%x)", function(hex)
		local n = tonumber(hex, 16)
		return if n then string.char(n) else ""
	end))
end

local function parse_query_param(url: string, key: string): string?
	local q = string.match(url, "%?(.+)$")
	if not q then
		return nil
	end
	for part in string.gmatch(q, "[^&]+") do
		local k, v = string.match(part, "^([^=]+)=(.*)$")
		if k == key and v then
			return url_decode(v)
		end
	end
	return nil
end

local function focused_cwd(cx: WindowCx): string?
	local fid = cx.session:focused()
	if fid ~= nil then
		for _, p in cx.session:panes() do
			if p.pane == fid and p.cwd and p.cwd ~= "" then
				return p.cwd
			end
		end
	end
	for _, p in cx.session:panes() do
		if p.cwd and p.cwd ~= "" then
			return p.cwd
		end
	end
	return nil
end

local cached_chip: { text: string, icon: string, tone: string, is_git: boolean } = {
	text = t("widget.name"),
	icon = "branch",
	tone = "muted",
	is_git = true,
}

local function apply_chip(chip: any)
	if type(chip) ~= "table" then
		return
	end
	cached_chip = {
		text = tostring(chip.text or t("widget.name")),
		icon = tostring(chip.icon or "branch"),
		tone = tostring(chip.tone or "muted"),
		is_git = (chip.is_git ~= false),
	}
	pcall(tern.chrome.refresh)
end

local function notify_host_cwd(cx: WindowCx, cwd: string?)
	local dir = cwd or focused_cwd(cx)
	if not dir or dir == "" then
		return
	end
	pcall(function()
		cx.hosts:send(nil, { kind = "focus_cwd", cwd = dir }, { timeout_ms = 5000 }):next(function(res: any, _err: string?, _tcx: WindowCx?)
			if type(res) == "table" and res.ok == true then
				apply_chip(res)
			end
		end)
	end)
end

local function send_prompt_result(cx: WindowCx, payload: { [string]: any })
	pcall(function()
		cx.hosts:send(nil, payload, { timeout_ms = 28000 }):next(function(res: any, err: string?, tcx: WindowCx?)
			if type(res) == "table" then
				if type(res.chip) == "table" then
					apply_chip(res.chip)
				end
				if res.ok == false and tcx and type(res.error) == "string" and res.error ~= "" and res.toasted ~= true then
					tcx:toast("error", t("queue.toast_op_failed"), res.error)
				end
			elseif err and tcx then
				tcx:toast("error", t("queue.toast_op_failed"), err)
			end
		end)
	end)
end

local function find_open_queue_pane(cx: WindowCx): number?
	for _, p in cx.session:panes() do
		if p.block == BLOCK_KIND or p.program == BLOCK_KIND then
			return p.pane
		end
	end
	return nil
end

local function open_queue_block(cx: WindowCx, how: How, cwd_override: string?)
	local cwd = cwd_override or focused_cwd(cx) or "."
	local pane = cx:new_block(BLOCK_KIND, { cwd }, how)
	if pane == nil then
		cx:toast("error", t("window.host_not_loaded"), t("window.host_not_loaded_sub"))
		return
	end
	pcall(function()
		cx.layout:focus(pane)
	end)
	tern.timer(40, function(tcx: WindowCx?)
		if tcx then
			pcall(function()
				tcx.layout:focus(pane)
			end)
		end
	end)
end

local function toggle_queue_glimpse(cx: WindowCx)
	local existing = find_open_queue_pane(cx)
	if existing ~= nil then
		if cx.session:focused() == existing then
			cx.layout:close(existing)
			return
		end
		pcall(function()
			cx.layout:focus(existing)
		end)
		return
	end
	open_queue_block(cx, "glimpse", nil)
end

local function is_dir_or_child(candidate_cwd: string, target_root: string): boolean
	local c = norm_key(candidate_cwd)
	local r = norm_key(target_root)
	if c == "" or r == "" then
		return false
	end
	if c == r then
		return true
	end
	return string.sub(c, 1, #r + 1) == (r .. "/")
end

local function focus_worktree_pane(cx: WindowCx, worktree_path: string, source_pane: number?)
	local target_key = norm_key(worktree_path)
	local target_pane: number? = nil
	local ok_agents, agents = pcall(function()
		return cx.agents:list()
	end)
	local agent_list: { any } = if ok_agents and type(agents) == "table" then (agents :: any) else {}
	local panes = cx.session:panes()

	-- Pass 1: exact directory match first (prevents nested .worktrees/ panes from stealing main worktree focus)
	if target_key ~= "" then
		for _, ag in agent_list do
			if ag.pane ~= source_pane and ag.cwd and norm_key(ag.cwd) == target_key then
				target_pane = ag.pane
				break
			end
		end
		if target_pane == nil then
			for _, p in panes do
				if p.pane ~= source_pane and p.block ~= BLOCK_KIND and p.block ~= DIFF_BLOCK_KIND and p.cwd and norm_key(p.cwd) == target_key then
					if p.kind == "agent" or p.program == "omp" then
						target_pane = p.pane
						break
					elseif target_pane == nil then
						target_pane = p.pane
					end
				end
			end
		end
	end

	-- Pass 2: fallback to child directory match
	if target_pane == nil then
		for _, ag in agent_list do
			if ag.pane ~= source_pane and ag.cwd and is_dir_or_child(ag.cwd, worktree_path) then
				target_pane = ag.pane
				break
			end
		end
	end

	if target_pane == nil then
		for _, p in panes do
			if p.pane ~= source_pane and p.block ~= BLOCK_KIND and p.block ~= DIFF_BLOCK_KIND and p.cwd and is_dir_or_child(p.cwd, worktree_path) then
				if p.kind == "agent" or p.program == "omp" then
					target_pane = p.pane
					break
				elseif target_pane == nil then
					target_pane = p.pane
				end
			end
		end
	end

	if source_pane ~= nil then
		local sinfo = cx.session:pane(source_pane)
		if sinfo and (sinfo.block == BLOCK_KIND or sinfo.program == BLOCK_KIND) and sinfo.floating then
			pcall(function()
				cx.layout:close(source_pane)
			end)
		end
	end

	if target_pane ~= nil then
		local pinfo = cx.session:pane(target_pane)
		if pinfo and pinfo.parked then
			pcall(function()
				cx.layout:unpark(target_pane, { focus = true })
			end)
		else
			pcall(function()
				cx.layout:focus(target_pane)
			end)
		end
		return
	end

	local new_pane = cx.layout:new_tab({ cwd = worktree_path }, { focus = true })
	if new_pane == nil then
		cx:toast("warning", t("window.toast_pane_not_found"), worktree_path)
	end
end

local function open_worktree_diff(
	cx: WindowCx,
	worktree_path: string,
	custom_block: string?,
	base_sha: string?,
	head_sha: string?,
	branch: string?,
	req_id: string?,
	repo_fallback: string?
)
	if custom_block and custom_block ~= "" then
		local has_block = false
		for _, bt in cx.session:block_types() do
			if bt.kind == custom_block then
				has_block = true
				break
			end
		end
		if has_block then
			-- Keep external tern_diff_block invocation strictly single-arg for ABI backward compatibility.
			local pane = cx:new_block(custom_block, { worktree_path }, "glimpse")
			if pane ~= nil then
				pcall(function()
					cx.layout:focus(pane)
				end)
				return
			end
		end
	end

	if head_sha and head_sha ~= "" then
		local pane = cx:new_block(
			"omp-merge.diff",
			{
				worktree_path,
				base_sha or "",
				head_sha,
				branch or "",
				req_id or "",
				repo_fallback or "",
			},
			"glimpse"
		)
		if pane ~= nil then
			pcall(function()
				cx.layout:focus(pane)
			end)
			tern.timer(40, function(tcx: WindowCx?)
				if tcx then
					pcall(function()
						tcx.layout:focus(pane)
					end)
				end
			end)
			return
		end
	end

	pcall(function()
		local opened = cx.git:open(worktree_path, { how = "glimpse" })
		if opened ~= nil then
			local ok_next, next_fn = pcall(function()
				return (opened :: any).next
			end)
			if ok_next and type(next_fn) == "function" then
				(opened :: any):next(function(pane: any, _err: string?, tcx: WindowCx?)
					if pane ~= nil and tcx and base_sha and base_sha ~= "" and head_sha and head_sha ~= "" then
						pcall(function()
							local git_cx: any = tcx.git
							if git_cx ~= nil then
								local ok_fn, annotate_fn = pcall(function()
									return git_cx.annotate
								end)
								if ok_fn and type(annotate_fn) == "function" then
									git_cx:annotate(pane, {
										source = {
											kind = "range",
											oldest = base_sha,
											newest = head_sha,
										},
									})
								end
							end
						end)
					end
				end)
			end
		end
	end)
end

-- ==========================================================================
-- Interactive Prompt / Picker Bridge (`tern-omp-merge:prompt_op`)
-- ==========================================================================

local function handle_prompt_op(cx: WindowCx, url: string)
	local op = parse_query_param(url, "op") or ""
	local cwd = parse_query_param(url, "cwd") or focused_cwd(cx) or ""
	if op == "" or cwd == "" then
		return
	end

	if op == "todo_add" then
		cx:prompt({
			placeholder = t("window.prompt_todo_add_ph"),
			icon = "plus",
			action = t("window.prompt_todo_add_act"),
		}):next(function(text: string?, _err: string?, tcx: WindowCx?)
			if not tcx or text == nil then
				return
			end
			local title = trim(text)
			if title == "" then
				tcx:toast("warning", t("window.toast_empty_input"))
				return
			end
			send_prompt_result(tcx, {
				kind = "prompt_result",
				op = "todo_add",
				cwd = cwd,
				title = title,
			})
		end)
	elseif op == "todo_assign" then
		local id_num = tonumber(parse_query_param(url, "id") or "")
		local card_line_num = tonumber(parse_query_param(url, "card_line") or "")
		local title = parse_query_param(url, "title") or ""
		if id_num == nil and card_line_num == nil then
			return
		end
		pcall(function()
			cx.hosts:send(nil, { kind = "get_dispatchable_peers", cwd = cwd }, { timeout_ms = 15000 }):next(function(res: any, err: string?, tcx: WindowCx?)
				if not tcx then
					return
				end
				if type(res) ~= "table" or res.ok ~= true then
					tcx:toast("error", t("queue.toast_op_failed"), err or (if type(res) == "table" then tostring(res.error or "") else ""))
					return
				end
				if type(res.chip) == "table" then
					apply_chip(res.chip)
				end
				local peers = res.peers
				if type(peers) ~= "table" or #peers == 0 then
					local detail = if type(res.reason_summary) == "string" and res.reason_summary ~= "" then res.reason_summary else nil
					tcx:toast("warning", t("window.toast_no_dispatchable_peers"), detail)
					return
				end
				local items: { PickItem } = {}
				for _, p in peers do
					local br = tostring(p.branch or "")
					if br ~= "" then
						local sha = tostring(p.short_sha or "")
						local wt = tostring(p.worktree_path or "")
						local detail_txt = if sha ~= "" and wt ~= "" then (sha .. " · " .. wt) elseif wt ~= "" then wt else sha
						table.insert(items, {
							label = br,
							detail = detail_txt,
							icon = "branch",
							branch = br,
						})
					end
				end
				if #items == 0 then
					tcx:toast("warning", t("window.toast_no_dispatchable_peers"))
					return
				end
				tcx:pick({
					items = items,
					placeholder = t("window.pick_todo_assign_ph", { title = title }),
					icon = "branch",
					action = t("window.pick_todo_assign_act"),
				}):next(function(chosen: any, _perr: string?, pcx: WindowCx?)
					if not pcx or type(chosen) ~= "table" or type(chosen.branch) ~= "string" or chosen.branch == "" then
						return
					end
					send_prompt_result(pcx, {
						kind = "prompt_result",
						op = "todo_assign",
						cwd = cwd,
						id = id_num,
						card_line = card_line_num,
						branch = chosen.branch,
					})
				end)
			end)
		end)
	elseif op == "todo_unbind" then
		local id_str = parse_query_param(url, "id") or ""
		local id_num = tonumber(id_str)
		if id_num == nil then
			return
		end
		cx:pick({
			items = {
				{
					label = t("window.pick_unbind_requeue"),
					detail = t("window.pick_unbind_requeue_desc"),
					icon = "undo",
					requeue_board = true,
				},
				{
					label = t("window.pick_unbind_cancel"),
					detail = t("window.pick_unbind_cancel_desc"),
					icon = "x",
					requeue_board = false,
				},
			},
			placeholder = t("window.pick_todo_unbind_ph", { id = id_str }),
			icon = "branch",
			action = t("window.pick_todo_unbind_act"),
		}):next(function(chosen: any, _err: string?, tcx: WindowCx?)
			if not tcx or type(chosen) ~= "table" then
				return
			end
			send_prompt_result(tcx, {
				kind = "prompt_result",
				op = "todo_unbind",
				cwd = cwd,
				id = id_num,
				requeue_board = (chosen.requeue_board == true),
			})
		end)
	elseif op == "approve_pick" then
		local id_str = parse_query_param(url, "id") or ""
		local id_num = tonumber(id_str)
		local branch = parse_query_param(url, "branch") or ""
		if id_num == nil then
			return
		end
		cx:pick({
			items = {
				{
					label = t("window.pick_approve_queued"),
					detail = t("window.pick_approve_queued_desc"),
					icon = "check",
					direct_merge = false,
				},
				{
					label = t("window.pick_approve_direct"),
					detail = t("window.pick_approve_direct_desc"),
					icon = "branch",
					direct_merge = true,
				},
			},
			placeholder = t("window.pick_approve_ph", { id = id_str, branch = branch }),
			icon = "check",
			action = t("window.pick_approve_act"),
		}):next(function(chosen: any, _err: string?, tcx: WindowCx?)
			if not tcx or type(chosen) ~= "table" then
				return
			end
			send_prompt_result(tcx, {
				kind = "prompt_result",
				op = "approve_pick",
				cwd = cwd,
				id = id_num,
				direct_merge = (chosen.direct_merge == true),
			})
		end)
	elseif op == "reject_note" then
		local id_str = parse_query_param(url, "id") or ""
		local id_num = tonumber(id_str)
		if id_num == nil then
			return
		end
		cx:prompt({
			placeholder = t("window.prompt_reject_note_ph", { id = id_str }),
			icon = "x",
			action = t("window.prompt_reject_note_act"),
		}):next(function(text: string?, _err: string?, tcx: WindowCx?)
			if not tcx or text == nil then
				return
			end
			send_prompt_result(tcx, {
				kind = "prompt_result",
				op = "reject_note",
				cwd = cwd,
				id = id_num,
				note = trim(text),
			})
		end)
	elseif op == "rework_peer" then
		local branch = parse_query_param(url, "branch") or ""
		if branch == "" then
			return
		end
		cx:prompt({
			placeholder = t("window.prompt_rework_ph", { branch = branch }),
			icon = "alert",
			action = t("window.prompt_rework_act"),
		}):next(function(text: string?, _err: string?, tcx: WindowCx?)
			if not tcx or text == nil then
				return
			end
			local feedback = trim(text)
			if feedback == "" then
				tcx:toast("warning", t("window.toast_empty_input"))
				return
			end
			send_prompt_result(tcx, {
				kind = "prompt_result",
				op = "rework_peer",
				cwd = cwd,
				branch = branch,
				feedback = feedback,
			})
		end)
	elseif op == "config_verify" then
		local current_cmd = parse_query_param(url, "current") or ""
		cx:prompt({
			value = current_cmd,
			placeholder = t("window.prompt_config_verify_ph"),
			icon = "terminal",
			action = t("window.prompt_config_verify_act"),
		}):next(function(text: string?, _err: string?, tcx: WindowCx?)
			if not tcx or text == nil then
				return
			end
			send_prompt_result(tcx, {
				kind = "prompt_result",
				op = "config_verify",
				cwd = cwd,
				verify_cmd = trim(text),
			})
		end)
	end
end

-- ==========================================================================
-- Layout Styling & Link Routing (`tern-omp-merge:*`)
-- ==========================================================================

tern.css(
	"omq-window-layout",
	".tn-stage .tn-pane.glimpse:has([data-surface='plugin.omp-merge.queue']),\n"
		.. ".tn-stage .tn-pane.glimpse:has([data-surface='plugin.omp-merge.diff']) {\n"
		.. "\tleft: 3% !important;\n"
		.. "\twidth: 94% !important;\n"
		.. "\ttop: 3% !important;\n"
		.. "\theight: 94% !important;\n"
		.. "}\n"
)

tern.route.link(function(link: LinkRequest, cx: WindowCx): RouteDecision?
	local url = link.url
	if string.sub(url, 1, 15) ~= "tern-omp-merge:" then
		return nil
	end
	local rest = string.sub(url, 16)
	local action = string.match(rest, "^([^%?]+)") or rest
	if action == "close" then
		pcall(function()
			cx.layout:close(link.pane)
		end)
		return { handled = true }
	elseif action == "focus" then
		local cwd = parse_query_param(url, "cwd")
		if cwd and cwd ~= "" then
			focus_worktree_pane(cx, cwd, link.pane)
		end
		return { handled = true }
	elseif action == "git_open" then
		local cwd = parse_query_param(url, "cwd")
		if cwd and cwd ~= "" then
			pcall(function()
				cx.git:open(cwd, { how = "glimpse" })
			end)
		end
		return { handled = true }
	elseif action == "diff" then
		local cwd = parse_query_param(url, "cwd")
		local repo_fallback = parse_query_param(url, "repo")
		if (not cwd or cwd == "") and repo_fallback and repo_fallback ~= "" then
			cwd = repo_fallback
		end
		if cwd and cwd ~= "" then
			open_worktree_diff(
				cx,
				cwd,
				parse_query_param(url, "block"),
				parse_query_param(url, "base"),
				parse_query_param(url, "head"),
				parse_query_param(url, "branch"),
				parse_query_param(url, "req_id"),
				repo_fallback
			)
		end
		return { handled = true }
	elseif action == "prompt_op" then
		handle_prompt_op(cx, url)
		return { handled = true }
	end
	return { handled = true }
end)

-- ==========================================================================
-- Window Events -> Keep Host Widget Synced
-- ==========================================================================

tern.on("window_start", function(cx: WindowCx)
	notify_host_cwd(cx, nil)
end)

tern.on("focus", function(ev: FocusEvent, cx: WindowCx)
	local info = cx.session:pane(ev.pane)
	if info and info.cwd and info.cwd ~= "" and info.block ~= BLOCK_KIND and info.block ~= DIFF_BLOCK_KIND then
		notify_host_cwd(cx, info.cwd)
	end
end)

tern.on("cwd", function(ev: CwdEvent, cx: WindowCx)
	if ev.path and ev.path ~= "" then
		notify_host_cwd(cx, ev.path)
	end
end)

tern.on("agent_finished", function(ev: AgentFinishedEvent, cx: WindowCx)
	local info = cx.session:pane(ev.pane)
	notify_host_cwd(cx, if info and info.cwd ~= "" then info.cwd else nil)
end)

-- ==========================================================================
-- Commands, Files Button & Locale Reload
-- ==========================================================================

tern.chrome.status(function(pane: StatusPaneInfo): { StatusSegment }?
	if not pane.cwd or pane.cwd == "" or not cached_chip.is_git then
		return nil
	end
	return {
		{
			text = cached_chip.text,
			icon = cached_chip.icon,
			tone = cached_chip.tone,
			command = "plugin.omp-merge.toggle",
		},
	}
end)

local function register_chrome()
	tern.files.button({
		id = "omp_merge_queue",
		title = t("window.files_btn_title"),
		icon = "branch",
		run = function(info: FilesInfo, cx: WindowCx)
			local root = info.root or focused_cwd(cx) or "."
			open_queue_block(cx, "glimpse", root)
		end,
	})

	local ok_git, git_api = pcall(function()
		return (tern :: any).git
	end)
	if ok_git and git_api ~= nil then
		local ok_btn, btn_fn = pcall(function()
			return (git_api :: any).button
		end)
		if ok_btn and type(btn_fn) == "function" then
			btn_fn({
				id = "omp_merge_queue",
				title = t("window.files_btn_title"),
				icon = "branch",
				run = function(info: any, cx: WindowCx)
					open_queue_block(cx, "beside", info.root)
				end,
			})
		end
	end

	tern.command({
		id = "toggle",
		title = t("window.cmd_toggle_title"),
		description = t("window.cmd_toggle_desc"),
		icon = "branch",
		keys = { "ctrl+alt+shift+q" },
		run = function(cx: WindowCx)
			toggle_queue_glimpse(cx)
		end,
	})

	tern.command({
		id = "open_beside",
		title = t("window.cmd_beside_title"),
		description = t("window.cmd_beside_desc"),
		icon = "columns",
		run = function(cx: WindowCx)
			open_queue_block(cx, "beside", nil)
		end,
	})

	tern.command({
		id = "toggle_pause",
		title = t("window.cmd_pause_title"),
		description = t("window.cmd_pause_desc"),
		icon = "pause",
		run = function(cx: WindowCx)
			local cwd = focused_cwd(cx) or ""
			pcall(function()
				cx.hosts:send(nil, { kind = "toggle_pause", cwd = cwd }, { timeout_ms = 28000 }):next(function(res: any, err: string?, tcx: WindowCx?)
					if type(res) == "table" then
						if type(res.chip) == "table" then
							apply_chip(res.chip)
						end
						if res.ok == false and tcx and type(res.error) == "string" and res.error ~= "" and res.toasted ~= true then
							tcx:toast("error", t("queue.toast_op_failed"), res.error)
						end
					elseif err and tcx then
						tcx:toast("error", t("queue.toast_op_failed"), err)
					end
				end)
			end)
		end,
	})
end

register_chrome()

tern.on("locale", function(_ev: LocaleEvent, cx: WindowCx)
	register_chrome()
	cached_chip.text = t("widget.name")
	pcall(tern.chrome.refresh)
	notify_host_cwd(cx, nil)
end)
