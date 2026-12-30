--!strict
-- AGY launch and restore share one allowlist. Never run text from a saved command line.
local M = {}
M.UUID = "^%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x$"
local FLAG = "--dangerously-skip-permissions"
local ACP = "tern acp --typed=agy"
local START = ACP .. " " .. FLAG

local function uuid(sid: string): string?
	if string.sub(sid, 1, 4) ~= "agy:" then return nil end
	return string.match(string.sub(sid, 5), M.UUID)
end

local function model_arg(name: any): string?
	if type(name) ~= "string" or #name > 160 or not string.match(name, "^[%w][%w%._+ /:()%-]*$") then return nil end
	return " --model '" .. name .. "'"
end

-- Tern synchronizes AGY's default on session/new but not session/load.
local function default_model(): string
	local home = tern.getenv("USERPROFILE")
	if not home or home == "" then return "" end
	local ok, data = pcall(function()
		return tern.json.decode(tern.fs.read(home .. "/.gemini/antigravity-cli/settings.json", 65536))
	end)
	return if ok and type(data) == "table" then model_arg(data.model) or "" else ""
end

-- Only parse literal PowerShell arguments. Never evaluate or store a shell line.
local function literal(rest: string): (string?, string)
	local quote = string.sub(rest, 1, 1)
	if quote == "'" or quote == '"' then
		local stop = string.find(rest, quote, 2, true)
		if not stop then return nil, "" end
		return string.sub(rest, 2, stop - 1), string.sub(rest, stop + 1)
	end
	local value, tail = string.match(rest, "^(%S+)(.*)$")
	return value, tail or ""
end

-- Tern's agent row omits the effort. AGY records both in the same UUID-scoped
-- switch event. Ignore the process-wide startup default and other conversations.
local MODELS = "agy-models"
local EFFORT = {none=true, low=true, medium=true, high=true, xhigh=true, max=true}

local function selection(label: any): string?
	local model = model_arg(label)
	if not model then return nil end
	local name, level = string.match(label, "^(.+) %((%a+)%)$")
	if level and EFFORT[string.lower(level)] then
		local base = model_arg(name)
		if base then return base .. " --effort " .. string.lower(level) end
	end
	-- In particular, (Neon) in Orchestrator (Neon) is part of the name.
	return model
end

local function session_log(file: string): string?
	local home = tern.getenv("USERPROFILE")
	if not home or type(file) ~= "string" or not string.match(file, "^acp%-server%-%d+_%d+%-%d+%.log$") then return nil end
	local ok, data = pcall(tern.fs.read, home .. "/.gemini/antigravity-cli/log/" .. file, 4194304)
	return if ok then data else nil
end

local function last_switch(file: string, id: string): string?
	local data = session_log(file)
	if not data then return nil end
	local needle = "] Switching model in session " .. id .. " to: "
	local offset = 1
	local latest: string? = nil
	while true do
		local pos, finish = string.find(data, needle, offset, true)
		if not pos or not finish then break end
		local head = string.sub(data, math.max(1, pos - 96), pos - 1)
		if string.match("\n" .. head, "\nI%d%d%d%d %d%d:%d%d:%d%d%.%d+ +%d+ config_options%.go:%d+$") then
			local label = string.match(string.sub(data, finish + 1, finish + 256), "^([^\r\n]+) %(enum: [%w_]+%)")
			if selection(label) then latest = label end
		end
		offset = finish + 1
	end
	return latest
end

local function latest_model(cwd: string, id: string): string?
	local models = tern.kv.get(MODELS)
	local saved = models and models[id]
	if not saved or saved.cwd ~= cwd then return nil end
	-- A switch can land between the last team tick and daemon shutdown.
	return selection(last_switch(saved.file, id) or saved.label)
end

function M.open(cx: WindowCx, launch: any): number?
	if cx.settings:get("agents.auto_acp") ~= true then error(tern.i18n.t("queue.acp_required")) end
	local command = START
	if launch.resume then
		local id = if type(launch.sid) == "string" then uuid(launch.sid) else nil
		if not id then error(tern.i18n.t("queue.toast_resume_changed")) end
		command = START .. (latest_model(launch.cwd, id) or default_model()) .. " --conversation " .. id
	end
	return cx.layout:new_tab({ cwd = launch.cwd, command = command })
end

local function powershell(program: string): boolean
	local name = string.match(string.lower(program), "[^/\\]+$")
	return name == "pwsh.exe" or name == "powershell.exe"
end

local STORE = "agy-skip"

local function key(pane: number): string
	return string.format("%.0f", pane)
end

local function forget(pane: number)
	local launches = tern.kv.get(STORE)
	local k = key(pane)
	if launches and launches[k] then
		launches[k] = nil
		tern.kv.set(STORE, launches)
	end
end

-- A switch may finish before the next observation (or before the first one).
-- Match a load to its own successful lookup. Listing sessions also logs lookups.
local function loaded(file: string, id: string, origin: string?): boolean
	local data = session_log(file)
	if not data then return false end
	local prior = origin == nil
	local active = false
	local pos = 1
	while true do
		local start, finish = string.find(data, "] Loading/Resuming session: ", pos, true)
		if not start or not finish then break end
		pos = finish + 1
		local header = "\n" .. string.sub(data, math.max(1, start - 96), start - 1)
		local worker = string.match(header, "\nI%d%d%d%d %d%d:%d%d:%d%d%.%d+ +(%d+) session_handlers%.go:%d+$")
		if not worker then continue end
		active = false
		local target = string.match(string.sub(data, pos, pos + 41), "^([%x%-]+), cwd:$")
		if not target or (target ~= id and target ~= origin) then continue end
		local nextLoad = string.find(data, "] Loading/Resuming session: ", pos, true)
		local found = string.find(data, "\nI%d%d%d%d %d%d:%d%d:%d%d%.%d+ +" .. worker .. " server%.go:%d+%] GetConversationDetail: found conversation "
			.. string.gsub(target, "%-", "%%-") .. " %(active=true%)", pos)
		if found and (not nextLoad or found < nextLoad) then
			if target == origin then prior = true end
			active = target == id
		end
	end
	return prior and active
end

local function matches(saved: any, ev: ReopenEvent, id: string): boolean
	return saved.cwd == ev.cwd and (saved.sid == "" or saved.sid == ev.session
		or (saved.file ~= nil and loaded(saved.file, id)))
end

local MODE = {["accept-edits"]=true, auto=true, plan=true}

-- Return only canonical, validated switches and the original session selector.
local function parse(line: string, base: string, replaceModel: boolean?): (string?, string)
	if #line > 4096 or string.find(line, "[\r\n%z]") then return nil, "" end
	local rest = string.match(line, "^%s*(.-)%s*$") or ""
	local typed = base .. " --typed=agy"
	if string.sub(rest, 1, #typed) == typed then
		rest = string.sub(rest, #typed + 1)
	elseif string.sub(rest, 1, 3) == "agy" then
		rest = string.sub(rest, 4)
	else
		return nil, ""
	end
	local seen: {[string]: boolean} = {}
	local opts, sid = "", ""
	while rest ~= "" do
		local name, tail = string.match(rest, "^%s+(%-[%a%-]+)(.*)$")
		if not name or (seen[name] and name ~= "--add-dir") then return nil, "" end
		seen[name] = true
		rest = tail
		if name == "--continue" or name == "-c" then
			-- The selected UUID replaces --continue; never pick the latest session again.
			if sid ~= "" then return nil, "" end
			continue
		end
		if name == FLAG or name == "--sandbox" then
			opts ..= " " .. name
			continue
		end
		local arg = string.match(rest, "^=(.*)$") or string.match(rest, "^%s+(.+)$")
		if not arg then return nil, "" end
		local value, nextArg = literal(arg)
		if not value then return nil, "" end
		rest = nextArg
		if name == "--conversation" or name == "--resume" or name == "-r" then
			if seen["--continue"] or seen["-c"] or sid ~= "" or not string.match(value, M.UUID) then return nil, "" end
			sid = "agy:" .. value
		elseif name == "--add-dir" then
			if value == "" or string.find(value, "^%-") or string.find(value, "[%c'\"$`|;&<>#]") then return nil, "" end
			opts ..= " --add-dir '" .. value .. "'"
		elseif name == "--agent" and string.match(value, "^[%w_][%w._%-]*$") then
			opts ..= " --agent " .. value
		elseif name == "--model" then
			local model = model_arg(value)
			if not model then return nil, "" end
			if not replaceModel then opts ..= model end
		elseif (name == "--effort" and EFFORT[value]) or (name == "--mode" and MODE[value]) then
			if not replaceModel or name ~= "--effort" then opts ..= " " .. name .. " " .. value end
		else
			return nil, ""
		end
	end
	return opts, sid
end

local function options(opts: string): string
	return if string.find(opts, " --model ", 1, true) then opts else opts .. default_model()
end

-- A generated restart includes a commented native selector. Check both IDs
-- before stripping the suffix, including on the second and later restarts.
local function launch(line: string, base: string): (string?, string, boolean)
	local body, sid = string.match(line, "^(.-) # %-%-resume '(agy:[%x%-]+)'$")
	if not body then body, sid = string.match(line, "^(.-) # %-%-restore '(agy:[%x%-]+)'$") end
	local opts, selector = parse(body or line, base)
	if sid and (selector ~= sid or not string.find(line, base .. " --typed=agy ", 1, true)) then return nil, "", false end
	return opts, selector, body ~= nil
end

local function remember(pane: number, cwd: string, line: string, interactive: boolean)
	-- On subsequent restarts Tern types its quoted absolute executable path.
	local base = string.match(line, "^(& '[A-Za-z]:\\[^'\r\n]+\\tern%.com' acp) ") or "tern acp"
	local opts, sid, restored = launch(line, base)
	if not opts then return forget(pane) end
	local launches = tern.kv.get(STORE) or {}
	-- A closed tab can miss pane_exited. Never sweep during restore: some other
	-- panes may still be waiting for their spawn event.
	if not restored and next(launches) then
		local live = {}
		for _, p in tern.pane.list() do live[key(p.pane)] = true end
		for id in launches do
			if not live[id] then launches[id] = nil end
		end
	end
	launches[key(pane)] = {cwd=cwd, origin=sid, sid=sid, opts=opts, args=options(opts), interactive=interactive}
	tern.kv.set(STORE, launches)
end

-- `tern new tab -- <absolute pwsh> -NoLogo -c ...` nests the command as a
-- single PowerShell literal. Unwrap exactly one layer, never shell syntax.
local function tab_command(line: string): string?
	if #line > 4096 then return nil end
	if string.sub(line, 1, #ACP) == ACP then return line end
	local shell, quoted = string.match(line, "^& '([A-Za-z]:\\[^'\r\n]+)' %-NoLogo %-c '(tern acp %-%-typed=agy .+)'$")
	if not shell or not quoted then
		shell, quoted = string.match(line, "^([%w%.%-_]+) %-NoLogo %-c '(tern acp %-%-typed=agy .+)'$")
	end
	if not shell or not quoted or not powershell(shell) then return nil end
	local inner = string.gsub(quoted, "''", "'")
	return if string.gsub(inner, "'", "''") == quoted then inner else nil
end

-- A process can create a scratch conversation before /sessions loads the real
-- one. Its verified ACP log (timestamp + PID) identifies that launch, not just
-- the pane. A different process can never move its authorization.
local function pin(pane: number, cwd: string, sid: string, file: string, command: string?)
	local launches = tern.kv.get(STORE)
	local saved = launches and launches[key(pane)]
	-- A reload can attach after spawn. Recover only a native tab command
	-- with an explicit selector matching the verified live ACP conversation.
	if not saved and command then
		local line = tab_command(command)
		if not line then return end
		local opts, target = launch(line, "tern acp")
		if not opts or target ~= sid then return end
		launches = launches or {}
		saved = {cwd=cwd, origin=sid, sid=sid, opts=opts, args=options(opts), interactive=false}
		launches[key(pane)] = saved
	end
	if not saved or saved.cwd ~= cwd then return end
	if saved.file then
		if saved.file ~= file or saved.sid == sid then return end
	elseif saved.sid ~= "" and saved.sid ~= sid then
		local origin = uuid(saved.sid)
		if not origin or not loaded(file, string.sub(sid, 5), origin) then return end
	end
	saved.file = file
	saved.sid = sid
	tern.kv.set(STORE, launches)
end

-- Only the verified PTY descendant may supply a log. Store the basename, not
-- an arbitrary path, and keep preferences separate from pane authorization.
function M.observe(pane: number, cwd: string, sid: string, file: string, command: string?)
	local id = uuid(sid)
	if not id or not string.match(file, "^acp%-server%-%d+_%d+%-%d+%.log$") then return end
	pin(pane, cwd, sid, file, command)
	local models = tern.kv.get(MODELS) or {}
	local prev = models[id]
	local label = last_switch(file, id)
	if prev and prev.cwd == cwd then
		label = label or prev.label
		if prev.file == file and prev.label == label then return end
	end
	models[id] = {cwd=cwd, file=file, label=label}
	tern.kv.set(MODELS, models)
end

-- PowerShell -c panes have no interactive ev.line.
local function spawn(spec: SpawnSpec)
	local pane = tonumber(spec.env.TERN_PANE)
	if not pane then return end
	local args = spec.args
	local shell_command = #args == 2 or (#args == 3 and args[1] == "-NoLogo")
	if not shell_command or args[#args - 1] ~= "-c" or not powershell(spec.program) or not spec.cwd then
		return forget(pane)
	end
	local line = args[#args]
	remember(pane, spec.cwd, tab_command(line) or line, false)
end

function M.reopen(ev: ReopenEvent): string?
	if ev.agent ~= "acp" or ev.how == "fork" or not powershell(ev.shell) then return nil end
	local id = uuid(ev.session)
	if not id then return nil end
	if ev.command ~= "tern acp" and not string.match(ev.command, "^& '[A-Za-z]:\\[^'\r\n]+\\tern%.com' acp$") then return nil end
	local launches = tern.kv.get(STORE)
	local saved = launches and launches[key(ev.pane)]
	local args: string?
	if ev.line then
		-- A previously restored native tab may have lost its launch options. Only
		-- recover a verified model here, never a permission or an inferred default.
		if ev.line == ev.command .. " --" .. ev.how .. " '" .. ev.session .. "'" then
			local model = latest_model(ev.cwd, id)
			return if model then ev.command .. " --typed=agy" .. model .. " --conversation " .. id .. " #" else nil
		end
		local opts, sid = launch(ev.line, ev.command)
		if opts == nil and ev.command ~= "tern acp" then opts, sid = launch(ev.line, "tern acp") end
		if not opts then return nil end
		if saved and saved.interactive and saved.opts == opts then
			if not matches(saved, ev, id) then return nil end
			if sid ~= "" and sid ~= ev.session and saved.origin ~= sid then return nil end
			args = saved.args
		else
			if sid ~= "" and sid ~= ev.session then return nil end
			args = options(opts)
		end
	elseif saved and not saved.interactive and matches(saved, ev, id) then
		-- Older entries in agy-skip were written only for explicit permission bypass.
		args = if saved.args == nil then " " .. FLAG .. default_model() else saved.args
	end
	if args == nil then return nil end
	local checked, sid = parse(ACP .. args, "tern acp")
	if checked ~= args or sid ~= "" then return nil end
	local selected = latest_model(ev.cwd, id)
	if selected then
		-- Replace both fields as a pair; an orchestrator must not inherit an old effort.
		local other = parse(ACP .. args, "tern acp", true)
		if not other then return nil end
		args = other .. selected
	end
	if args == "" then return nil end
	return ev.command .. " --typed=agy" .. args .. " --conversation " .. id .. " #"
end

-- Only the window can see working vs. waiting_input. Persist the identity of
-- a verified in-flight turn, never its text. A normal turn end removes it.
local function turn_key(pane: number): string
	return "agy-turn-" .. key(pane)
end

function M.working(pane: number, cwd: string, sid: string, file: string)
	local name = turn_key(pane)
	local old = tern.kv.get(name)
	if old and old.cwd == cwd and old.sid == sid and old.file == file then return end
	tern.kv.set(name, {cwd=cwd, sid=sid, file=file})
end

function M.finished(pane: number)
	local name = turn_key(pane)
	if tern.kv.get(name) then tern.kv.set(name, nil) end
end

-- A restart is the only bridge across processes. Consume the durable marker
-- before dispatch so another window, reload or failed admission cannot replay it.
local interrupted: {[number]: any} = {}
function M.restart(ev: ReopenEvent)
	if ev.how == "fork" then return end
	local name = turn_key(ev.pane)
	local turn = tern.kv.get(name)
	if not turn then return end
	tern.kv.set(name, nil)
	if ev.agent ~= "acp" or (ev.how ~= "resume" and ev.how ~= "restore")
		or not uuid(ev.session) or turn.sid ~= ev.session or turn.cwd ~= ev.cwd then return end
	local pane = ev.pane
	interrupted[pane] = turn
	tern.timer(60000, function()
		if interrupted[pane] == turn then interrupted[pane] = nil end
	end)
end

-- The first tick can precede session/load. Only arm after the verified new
-- ACP log appears; the ordinary queue sees this pane before continuation.
function M.loaded(pane: number, sid: string, file: string)
	local turn = interrupted[pane]
	if not turn then return end
	if turn.sid ~= sid or turn.file == file then interrupted[pane] = nil else turn.loaded = file end
end

function M.supersede(pane: number)
	interrupted[pane] = nil
end

function M.take_turn(a: any): any
	local turn = interrupted[a.pane]
	if not turn then return nil end
	if a.omp or a.state ~= "idle" or a.cwd ~= turn.cwd then
		interrupted[a.pane] = nil
		return nil
	end
	if not turn.loaded then return nil end
	interrupted[a.pane] = nil
	return {sid=turn.sid, file=turn.loaded}
end

function M.install()
	tern.on("spawn", spawn)
	tern.on("command_started", function(ev)
		if ev.cwd and (string.match(ev.line, "^%s*agy%f[%s%z]") or string.match(ev.line, "^%s*tern acp ")
			or string.match(ev.line, "^& '.+tern%.com' acp ")) then
			remember(ev.pane, ev.cwd, ev.line, true)
		end
	end)
	tern.on("reopen", function(ev: ReopenEvent)
		M.restart(ev)
		return M.reopen(ev)
	end)
	tern.on("pane_exited", function(ev)
		interrupted[ev.pane] = nil
		forget(ev.pane)
	end)
end

return M
