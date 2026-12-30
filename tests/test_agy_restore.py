"""Exercise the production Luau reopen filter in an isolated Tern daemon."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest


TERN = shutil.which("tern.exe")
ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(TERN, "requires the Windows Tern plugin runner")
class AgyRestore(unittest.TestCase):
    def test_switch_in_running_acp(self):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            package = root / "plugins" / "restore-test"
            package.mkdir(parents=True)
            shutil.copyfile(ROOT / "agy.luau", package / "agy.luau")
            (package / "plugin.toml").write_text(
                'schema = 1\nid = "restore-test"\nname = "Restore test"\nversion = "1.0.0"\nhost = "host.luau"\n',
                encoding="utf-8",
            )
            (package / "host.luau").write_text(CASES, encoding="utf-8")
            (root / ".gemini/antigravity-cli/log").mkdir(parents=True)
            pipe = rf"\\.\pipe\tern-restore-{root.name}"
            env = dict(os.environ, USERPROFILE=scratch, HOME=scratch, APPDATA=scratch,
                       LOCALAPPDATA=scratch, TERN_CONFIG_DIR=scratch, TERN_DAEMON_SOCKET=pipe)
            # Use a private, windowless daemon. Never attach to the user's Tern.
            with subprocess.Popen([TERN, "daemon", "--socket", pipe], env=env, cwd=root) as daemon:
                try:
                    deadline = time.monotonic() + 8
                    while not (package / "passed").exists():
                        if time.monotonic() >= deadline:
                            log = root / "Tern/Logs/tern-daemon.log"
                            self.fail(log.read_text(encoding="utf-8")[-1500:] if log.exists() else "No plugin result")
                        try:
                            self.fail(f"Tern exited: {daemon.wait(timeout=0.05)}")
                        except subprocess.TimeoutExpired:
                            pass
                finally:
                    daemon.terminate()
                    daemon.wait(timeout=5)


CASES = r"""
local agy = require("./agy")
local a = "agy:11111111-2222-3333-4444-555555555555"
local b = "agy:22222222-2222-3333-4444-555555555555"
local file = "acp-server-20261230_112600-9728.log"
local dir = tern.getenv("USERPROFILE")
local path = dir .. "/.gemini/antigravity-cli/log/" .. file
local flag = " --dangerously-skip-permissions"
local ev = {agent="acp", pane=1, cwd=dir, shell="pwsh.exe", command="tern acp", how="resume", session=b, line="agy" .. flag}
local expected = "tern acp --typed=agy" .. flag .. " --conversation " .. string.sub(b,5) .. " #"
local function start()
    tern.kv.set("agy-skip", {["1"]={cwd=dir, sid="", interactive=true, opts=flag, args=flag}})
    agy.observe(1, dir, a, file)
end
start()
agy.observe(1, dir, b, "acp-server-20261230_112601-9999.log")
assert(agy.reopen(ev)==nil, "a different process must not inherit permission")
agy.observe(1, dir, b, file)
assert(agy.reopen(ev)==expected, "same process /sessions switch")
ev.how="fork"
assert(agy.reopen(ev)==nil, "no permission on fork")
ev.how="resume"
ev.line="agy"
assert(not string.find(agy.reopen(ev) or "", flag, 1, true), "ordinary launch")
ev.line="agy" .. flag
start()
local load = "I1230 11:26:11.329195     754 session_handlers.go:826] Loading/Resuming session: " .. string.sub(b,5) .. ", cwd: test\n"
local found = "I1230 11:26:11.677185     754 server.go:4536] GetConversationDetail: found conversation " .. string.sub(b,5) .. " (active=true)\n"
tern.fs.write(path, found .. load .. (string.gsub(found, "754 ", "755 ")))
assert(agy.reopen(ev)==nil, "listing or a failed load is not a switch")
tern.fs.write(path, load .. found)
assert(agy.reopen(ev)==expected, "exit before next observation")
ev.cwd=dir .. "/other"
assert(agy.reopen(ev)==nil, "different directory")
ev.cwd=dir
ev.line="agy" .. flag .. " --conversation " .. string.sub(a,5)
local function explicit()
    tern.kv.set("agy-skip", {["1"]={cwd=dir, sid=a, origin=a, interactive=true, opts=flag, args=flag}})
    agy.observe(1, dir, b, file)
end
explicit()
assert(agy.reopen(ev)==nil, "unrelated process without evidence of the initial selector")
local original = string.gsub(load .. found, "22222222", "11111111")
tern.fs.write(path, original .. load .. found)
explicit()
assert(agy.reopen(ev)==expected, "two verified loads before the first observation")
ev.line=nil
tern.kv.set("agy-skip", {["1"]={cwd=dir,sid="",interactive=false,opts=flag,args=flag}})
agy.observe(1,dir,a,file)
agy.observe(1,dir,b,file)
assert(agy.reopen(ev)==expected, "queue launch follows the same verified process")
tern.kv.set("agy-skip",{})
local function wrapped(target)
    return "& 'C:\\Program Files\\PowerShell\\pwsh.exe' -NoLogo -c 'tern acp --typed=agy" .. flag .. " --model ''Gemini Neon'' --effort high --conversation " .. string.sub(target,5) .. "'"
end
for _, bad in {wrapped(a),wrapped(b).."; echo test",(string.gsub(wrapped(b),"pwsh.exe","other.exe",1))} do
    agy.observe(1,dir,b,file,bad)
    assert(not agy.reopen(ev),"wrong command or session")
end
agy.observe(1,dir,b,file,wrapped(b))
assert(agy.reopen(ev)=="tern acp --typed=agy"..flag.." --model 'Gemini Neon' --effort high --conversation "..string.sub(b,5).." #","wrapped CLI tab")
local quotedTern = "& 'C:\\Users\\test\\AppData\\Local\\Programs\\Tern\\tern.com' acp"
local evTern = {agent="acp", pane=1, cwd=dir, shell="powershell.exe", command=quotedTern, how="resume", session=b, line=nil}
assert(agy.reopen(evTern)==quotedTern.." --typed=agy"..flag.." --model 'Gemini Neon' --effort high --conversation "..string.sub(b,5).." #","wrapped CLI tab with quoted tern.com command")
tern.kv.set("agy-skip",{})
local plainWrapped = "powershell.exe -NoLogo -c 'tern acp --typed=agy"..flag.." --conversation "..string.sub(b,5).."'"
agy.observe(1,dir,b,file,plainWrapped)
assert(agy.reopen(evTern)==quotedTern.." --typed=agy"..flag.." --conversation "..string.sub(b,5).." #","unquoted powershell.exe CLI tab with quoted tern.com command")
local idle = {pane=1, cwd=dir, state="idle"}
local fresh = "acp-server-20261230_114433-6666.log"
local function restore(state, id, how)
    agy.working(1,dir,b,file)
    if state ~= "working" then agy.finished(1) end
    ev.session, ev.how = id or b, how or "resume"
    agy.restart(ev)
    agy.loaded(1,ev.session,fresh)
end
for _, state in {"idle", "waiting_input", "exited", "done", "failed"} do
    restore(state)
    assert(not agy.take_turn(idle),state .. " must stay quiet")
end
restore("working",a)
assert(not agy.take_turn(idle),"another UUID")
ev.cwd=dir.."/elsewhere"
restore("working")
assert(not agy.take_turn(idle),"other cwd")
ev.cwd=dir
restore("working",b,"fork")
assert(not agy.take_turn(idle),"fork")
ev.how="restore"
agy.restart(ev)
assert(not agy.take_turn(idle),"wait until session/load succeeds")
agy.loaded(1,b,fresh)
local turn=agy.take_turn(idle)
assert(turn and turn.sid==b and turn.file==fresh,"resume the original, not its fork")
agy.restart(ev)
agy.loaded(1,b,fresh)
assert(not agy.take_turn(idle),"once per interruption")
restore("working")
agy.loaded(1,a,fresh)
assert(not agy.take_turn(idle),"UUID changed while attaching")
restore("working")
assert(not agy.take_turn({pane=1,cwd=dir,state="waiting_input"}) and not agy.take_turn(idle),"waiting on restore")
restore("working")
assert(not agy.take_turn({pane=1,cwd=dir,state="working"}) and not agy.take_turn(idle),"already running")
restore("working")
agy.supersede(1)
assert(not agy.take_turn(idle),"queue delivery takes precedence")
restore("working")
assert(agy.take_turn(idle).sid==b and not agy.take_turn(idle),"one continuation per actual restart")
tern.fs.write(tern.plugin.dir .. "/passed", "ok")
"""
