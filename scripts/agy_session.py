#!/usr/bin/env python3
"""Resolve a local Tern pane's live Antigravity ACP identity without sending input."""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import json
import mmap
import os
from pathlib import Path
import re
import sys


class _ProcessEntry(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
    ]


def _processes() -> dict[int, tuple[int, str]]:
    # A pane's PTY child may be a shell or tern.com, not the ACP server.
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    snapshot = kernel.CreateToolhelp32Snapshot(0x02, 0)  # TH32CS_SNAPPROCESS
    if snapshot == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    handle = wintypes.HANDLE(snapshot)
    try:
        entry = _ProcessEntry()
        entry.dwSize = ctypes.sizeof(entry)
        rows = {}
        read = kernel.Process32FirstW
        while read(handle, ctypes.byref(entry)):
            rows[entry.th32ProcessID] = (entry.th32ParentProcessID, entry.szExeFile.lower())
            read = kernel.Process32NextW
        if ctypes.get_last_error() != 18:  # ERROR_NO_MORE_FILES
            raise ctypes.WinError(ctypes.get_last_error())
        return rows
    finally:
        kernel.CloseHandle(handle)


def _started_ns(pid: int) -> int:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = wintypes.HANDLE
    handle = wintypes.HANDLE(kernel.OpenProcess(0x1000, False, pid))  # QUERY_LIMITED_INFORMATION
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        created, exited, system, user = (ctypes.c_uint64() for _ in range(4))
        if not kernel.GetProcessTimes(handle, ctypes.byref(created), ctypes.byref(exited),
                                      ctypes.byref(system), ctypes.byref(user)):
            raise ctypes.WinError(ctypes.get_last_error())
        if exited.value:
            raise RuntimeError("ACP process exited")
        return (created.value - 116444736000000000) * 100  # FILETIME -> Unix ns
    finally:
        kernel.CloseHandle(handle)


# Match only ACP lifecycle records. A load request and even a stream start
# are logged for missing sessions; require its successful lookup on the same worker.
_STATUS = re.compile(
    rb"^I\d{4} \d\d:\d\d:\d\d\.\d+ +(?P<worker>\d+) "
    rb"(?:server\.go:\d+\] Created conversation (?P<new>[^ \r\n]+) \(backend="
    rb"|session_handlers\.go:\d+\] Loading/Resuming session: (?P<load>[^,\r\n]+), cwd:"
    rb"|server\.go:\d+\] GetConversationDetail: found conversation (?P<found>[^ \r\n]+) \(active=true\))",
    re.MULTILINE,
)


def _current_session(log: Path) -> str:
    current = pending = None
    with log.open("rb") as stream:
        if os.fstat(stream.fileno()).st_size == 0:
            raise RuntimeError("ACP session log is empty; waiting for initialization")
        with mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
            for marker in _STATUS.finditer(data):
                if marker["new"]:
                    current, pending = marker["new"], None
                elif marker["load"]:
                    current, pending = None, (marker["worker"], marker["load"])
                elif pending == (marker["worker"], marker["found"]):
                    current, pending = marker["found"], None
    if not current:
        raise RuntimeError("ACP session is not ready")
    if not re.fullmatch(rb"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}", current):
        raise RuntimeError("Invalid ACP session ID")
    return "agy:" + current.decode("ascii").lower()


def _pane_child(rows: dict[int, tuple[int, str]], pid: int, child: int) -> int | None:
    chain = set()
    parent = child
    while parent != pid and parent in rows and parent not in chain:
        chain.add(parent)
        parent = rows[parent][0]
    if parent != pid:
        return None
    started = _started_ns(child)
    # A parent PID may already have been reused by an unrelated shell.
    parent = child
    previous = started
    while parent != pid:
        parent = rows[parent][0]
        stamp = _started_ns(parent)
        if stamp > previous:
            raise RuntimeError("Stale pane process ancestry")
        previous = stamp
    return started


def resolve_session(pid: int) -> dict[str, str | int]:
    if os.name != "nt" or pid <= 0:
        raise RuntimeError("A local Windows pane PID is required")
    rows = _processes()
    if pid not in rows:
        raise RuntimeError("Pane process not found")
    log_dir = Path.home() / ".gemini" / "antigravity-cli" / "log"
    matches = []
    for child, (_, name) in rows.items():
        if name != "agy.exe":
            continue
        started = _pane_child(rows, pid, child)
        if started is None:
            continue
        for log in log_dir.glob(f"acp-server-????????_??????-{child}.log"):
            stat = log.stat()
            birth = stat.st_birthtime_ns if hasattr(stat, "st_birthtime_ns") else stat.st_ctime_ns
            if birth >= started:
                matches.append((child, started, log))
    if len(matches) != 1:
        raise RuntimeError("Expected exactly one live agy ACP server for this pane")
    child, started, log = matches[0]
    size = log.stat().st_size
    session_id = _current_session(log)
    if _started_ns(child) != started:
        raise RuntimeError("ACP process changed during lookup")
    return {"session_id": session_id, "pid": child, "log": str(log), "size": size}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pid", required=True, type=int)
    parser.add_argument("--omp", type=int, help="Check a bound OMP process against its live Tern pane")
    args = parser.parse_args()
    try:
        if args.omp is not None:
            rows = _processes()
            if (args.pid not in rows or args.omp not in rows or rows[args.omp][1] != "omp.exe"
                    or not _pane_child(rows, args.pid, args.omp)):
                raise RuntimeError("OMP does not belong to this pane")
            return 0
        result = resolve_session(args.pid)
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"agy_session: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
