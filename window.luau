--!strict
-- OMP Merge Queue — Tern Window Runtime:
-- 1. Palette commands & Ctrl+Alt+Shift+M shortcut to open/toggle `omp-merge.queue` (glimpse or side split).
-- 2. Tracks active pane cwd & agent turn completions (`window_start`, `focus`, `cwd`, `agent_finished`) to keep statusbar widget live.
-- 3. Claims `tern-omp-merge:` links from the block/widget card to focus worktree agent panes or open diff review views.

local t = tern.i18n.t

local BLOCK_KIND = "omp-merge.queue"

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
	text = "OMP 合入队列",
	icon = "branch",
	tone = "muted",
	is_git = true,
}

local function notify_host_cwd(cx: WindowCx, cwd: string?)
	local dir = cwd or focused_cwd(cx)
	if not dir or dir == "" then
		return
	end
	pcall(function()
		cx.hosts:send(nil, { kind = "focus_cwd", cwd = dir }, { timeout_ms = 5000 }):next(function(res: any, _err: string?, _tcx: WindowCx?)
			if type(res) == "table" and res.ok == true then
				cached_chip = {
					text = tostring(res.text or t("widget.name")),
					icon = tostring(res.icon or "branch"),
					tone = tostring(res.tone or "muted"),
					is_git = (res.is_git ~= false),
				}
				pcall(tern.chrome.refresh)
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
	local target_pane: number? = nil
	local ok_agents, agents = pcall(function()
		return cx.agents:list()
	end)
	if ok_agents and type(agents) == "table" then
		for _, ag in agents do
			if ag.cwd and is_dir_or_child(ag.cwd, worktree_path) then
				target_pane = ag.pane
				break
			end
		end
	end

	if target_pane == nil then
		for _, p in cx.session:panes() do
			if p.pane ~= source_pane and p.block ~= BLOCK_KIND and p.cwd and is_dir_or_child(p.cwd, worktree_path) then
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

local function open_worktree_diff(cx: WindowCx, worktree_path: string, custom_block: string?)
	if custom_block and custom_block ~= "" then
		local has_block = false
		for _, bt in cx.session:block_types() do
			if bt.kind == custom_block then
				has_block = true
				break
			end
		end
		if has_block then
			local pane = cx:new_block(custom_block, { worktree_path }, "glimpse")
			if pane ~= nil then
				pcall(function()
					cx.layout:focus(pane)
				end)
				return
			end
		end
	end
	pcall(function()
		cx.git:open(worktree_path, { how = "glimpse" })
	end)
end

-- ==========================================================================
-- Layout Styling & Link Routing (`tern-omp-merge:*`)
-- ==========================================================================

tern.css(
	"omq-window-layout",
	".tn-stage .tn-pane.glimpse:has([data-surface='plugin.omp-merge.queue']) {\n"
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
	elseif action == "diff" then
		local cwd = parse_query_param(url, "cwd")
		if cwd and cwd ~= "" then
			open_worktree_diff(cx, cwd, parse_query_param(url, "block"))
		end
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
	if info and info.cwd and info.cwd ~= "" and info.block ~= BLOCK_KIND then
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

	local git_api = (tern :: any).git
	if type(git_api) == "table" and type(git_api.button) == "function" then
		git_api.button({
			id = "omp_merge_queue",
			title = t("window.files_btn_title"),
			icon = "branch",
			run = function(info: any, cx: WindowCx)
				open_queue_block(cx, "beside", info.root)
			end,
		})
	end

	tern.command({
		id = "toggle",
		title = t("window.cmd_toggle_title"),
		description = t("window.cmd_toggle_desc"),
		icon = "branch",
		keys = { "ctrl+alt+shift+m" },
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
				cx.hosts:send(nil, { kind = "toggle_pause", cwd = cwd }, { timeout_ms = 3000 })
			end)
		end,
	})
end

register_chrome()

tern.on("locale", function(_ev: LocaleEvent, _cx: WindowCx)
	register_chrome()
	pcall(tern.chrome.refresh)
end)
