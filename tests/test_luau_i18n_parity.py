import pathlib
import re
import tomllib
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
PLUGIN_TOML = REPO_ROOT / "plugin.toml"
HOST_LUAU = REPO_ROOT / "host.luau"
WINDOW_LUAU = REPO_ROOT / "window.luau"
CSS_FILE = REPO_ROOT / "omp-merge.css"
ZH_TOML = REPO_ROOT / "locales" / "zh.toml"
EN_TOML = REPO_ROOT / "locales" / "en.toml"
README_MD = REPO_ROOT / "README.md"

CJK_RE = re.compile(r"[\u4e00-\u9fff]")
PLACEHOLDER_RE = re.compile(r"\{([A-Za-z0-9_]+)\}")
T_CALL_RE = re.compile(r"""\bt\(\s*(["'])([A-Za-z0-9_.-]+)\1""")

MR_STATUS_KEYS = {
    "queue.status_QUEUED",
    "queue.status_REVIEWING",
    "queue.status_CHANGES_REQUESTED",
    "queue.status_BLOCKED_HUMAN",
    "queue.status_APPROVED",
    "queue.status_MERGING",
    "queue.status_VERIFYING",
    "queue.status_MERGED",
    "queue.status_SUPERSEDED",
    "queue.status_REJECTED",
}

TODO_STATUS_KEYS = {
    "queue.todo_status_PENDING",
    "queue.todo_status_IN_PROGRESS",
    "queue.todo_status_IN_REVIEW",
    "queue.todo_status_BLOCKED",
    "queue.todo_status_REJECTED",
    "queue.todo_status_DONE",
    "queue.todo_status_CANCELLED",
    "queue.todo_status_UNTRACKED",
}

MANIFEST_KEYS = {
    "manifest.name",
    "manifest.description",
}


def flatten_toml(path: pathlib.Path) -> dict[str, str]:
    with path.open("rb") as f:
        data = tomllib.load(f)
    flat: dict[str, str] = {}
    for section, table in data.items():
        if isinstance(table, dict):
            for k, v in table.items():
                flat[f"{section}.{k}"] = str(v)
        else:
            flat[section] = str(table)
    return flat


def extract_luau_string_literals(source: str) -> list[tuple[int, str]]:
    """Extract all non-comment string literals (line_no, literal_text) from Luau source."""
    literals: list[tuple[int, str]] = []
    i = 0
    n = len(source)
    line = 1

    while i < n:
        ch = source[i]
        if ch == "\n":
            line += 1
            i += 1
            continue

        # Comments: --[[ ... ]] or -- ...
        if ch == "-" and i + 1 < n and source[i + 1] == "-":
            i += 2
            # Check long comment --[=[ ... ]=]
            if i < n and source[i] == "[":
                j = i + 1
                while j < n and source[j] == "=":
                    j += 1
                if j < n and source[j] == "[":
                    eqs = "=" * (j - i - 1)
                    close_tok = "]" + eqs + "]"
                    end_idx = source.find(close_tok, j + 1)
                    if end_idx == -1:
                        break
                    line += source[i : end_idx + len(close_tok)].count("\n")
                    i = end_idx + len(close_tok)
                    continue
            # Single-line comment
            nl = source.find("\n", i)
            if nl == -1:
                break
            i = nl
            continue

        # Long string literal [=[ ... ]=]
        if ch == "[":
            j = i + 1
            while j < n and source[j] == "=":
                j += 1
            if j < n and source[j] == "[":
                eqs = "=" * (j - i - 1)
                close_tok = "]" + eqs + "]"
                start_line = line
                end_idx = source.find(close_tok, j + 1)
                if end_idx == -1:
                    break
                content = source[j + 1 : end_idx]
                literals.append((start_line, content))
                line += source[i : end_idx + len(close_tok)].count("\n")
                i = end_idx + len(close_tok)
                continue

        # Quoted string literal "..." or '...' or backtick interpolated `...`
        if ch in ('"', "'", "`"):
            quote = ch
            start_line = line
            i += 1
            buf: list[str] = []
            while i < n:
                c = source[i]
                if c == "\\" and i + 1 < n:
                    buf.append(source[i + 1])
                    if source[i + 1] == "\n":
                        line += 1
                    i += 2
                    continue
                if c == quote:
                    i += 1
                    break
                if c == "\n":
                    line += 1
                buf.append(c)
                i += 1
            literals.append((start_line, "".join(buf)))
            continue

        i += 1

    return literals


def strip_luau_comments(source: str) -> str:
    """Return Luau source with comments replaced by spaces, preserving code & strings."""
    out: list[str] = []
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        if ch == "-" and i + 1 < n and source[i + 1] == "-":
            i += 2
            if i < n and source[i] == "[":
                j = i + 1
                while j < n and source[j] == "=":
                    j += 1
                if j < n and source[j] == "[":
                    eqs = "=" * (j - i - 1)
                    close_tok = "]" + eqs + "]"
                    end_idx = source.find(close_tok, j + 1)
                    if end_idx == -1:
                        break
                    out.append("\n" * source[i : end_idx + len(close_tok)].count("\n"))
                    i = end_idx + len(close_tok)
                    continue
            nl = source.find("\n", i)
            if nl == -1:
                break
            i = nl
            continue
        if ch in ('"', "'", "`"):
            quote = ch
            out.append(ch)
            i += 1
            while i < n:
                c = source[i]
                out.append(c)
                if c == "\\" and i + 1 < n:
                    out.append(source[i + 1])
                    i += 2
                    continue
                i += 1
                if c == quote:
                    break
            continue
        out.append(ch)
        i += 1
    return "".join(out)


class TestLuauI18nParity(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.zh = flatten_toml(ZH_TOML)
        cls.en = flatten_toml(EN_TOML)
        with PLUGIN_TOML.open("rb") as f:
            cls.plugin_manifest = tomllib.load(f)
        cls.host_src = HOST_LUAU.read_text(encoding="utf-8")
        cls.window_src = WINDOW_LUAU.read_text(encoding="utf-8")
        cls.css_src = CSS_FILE.read_text(encoding="utf-8")
        cls.readme_src = README_MD.read_text(encoding="utf-8")
        cls.host_code = strip_luau_comments(cls.host_src)
        cls.window_code = strip_luau_comments(cls.window_src)

    def test_locale_key_and_placeholder_parity(self) -> None:
        zh_keys = set(self.zh.keys())
        en_keys = set(self.en.keys())
        self.assertEqual(
            zh_keys,
            en_keys,
            f"Locale key mismatch: zh-only={sorted(zh_keys - en_keys)}, en-only={sorted(en_keys - zh_keys)}",
        )
        for key in sorted(zh_keys):
            zh_vars = sorted(PLACEHOLDER_RE.findall(self.zh[key]))
            en_vars = sorted(PLACEHOLDER_RE.findall(self.en[key]))
            self.assertEqual(
                zh_vars,
                en_vars,
                f"Interpolation placeholder mismatch for key '{key}': zh={zh_vars}, en={en_vars}",
            )

    def test_all_luau_t_keys_exist_and_no_dangling_keys(self) -> None:
        referenced: set[str] = set()
        for src in (self.host_code, self.window_code):
            for m in T_CALL_RE.finditer(src):
                referenced.add(m.group(2))

        all_locale_keys = set(self.zh.keys())

        missing = sorted(referenced - all_locale_keys)
        self.assertEqual(missing, [], f"Undefined i18n keys referenced in Luau: {missing}")

        # Verify dynamic status key families exist when their dynamic prefix lookups exist
        if '"queue.status_"' in self.host_code:
            missing_mr = sorted(MR_STATUS_KEYS - all_locale_keys)
            self.assertEqual(missing_mr, [], f"Missing MR status keys: {missing_mr}")
            referenced.update(MR_STATUS_KEYS)
        if '"queue.todo_status_"' in self.host_code:
            missing_todo = sorted(TODO_STATUS_KEYS - all_locale_keys)
            self.assertEqual(missing_todo, [], f"Missing Todo status keys: {missing_todo}")
            referenced.update(TODO_STATUS_KEYS)

        referenced.update(MANIFEST_KEYS)

        dangling = sorted(all_locale_keys - referenced)
        self.assertEqual(dangling, [], f"Dangling unused locale keys: {dangling}")

    def test_zero_hardcoded_chinese_in_luau_literals(self) -> None:
        offenders: list[str] = []
        for path, src in ((HOST_LUAU, self.host_src), (WINDOW_LUAU, self.window_src)):
            for line_no, text in extract_luau_string_literals(src):
                if CJK_RE.search(text):
                    offenders.append(f"{path.name}:{line_no}: {text!r}")
        self.assertEqual(offenders, [], f"Hardcoded Chinese string literals found:\n" + "\n".join(offenders))

    def test_prompt_op_bridge_and_tabs_and_main_routing_contracts(self) -> None:
        expected_ops = [
            "todo_add",
            "todo_assign",
            "todo_unbind",
            "approve_pick",
            "reject_note",
            "rework_peer",
            "config_verify",
        ]
        for op in expected_ops:
            self.assertIn(f'"{op}"', self.host_code, f"host.luau missing prompt_op '{op}'")
            self.assertIn(f'"{op}"', self.window_code, f"window.luau missing prompt_op '{op}'")

        # Bridge message kinds
        for kind in ("get_dispatchable_peers", "prompt_result", "focus_cwd", "toggle_pause"):
            self.assertIn(f'"{kind}"', self.host_code, f"host.luau missing message kind '{kind}'")
            self.assertIn(f'"{kind}"', self.window_code, f"window.luau missing message kind '{kind}'")

        # 4 tabs in host.luau
        for tab_name in ("active", "all", "todo", "peers"):
            self.assertIn(f'"tab={tab_name}"', self.host_code, f"host.luau missing tab button '{tab_name}'")

        # Main worktree resolver
        self.assertIn("resolve_main_worktree_cwd", self.host_code, "host.luau missing resolve_main_worktree_cwd")

        # Locale listeners in both host and window
        self.assertRegex(self.host_code, r'tern\.on\(\s*"locale"', "host.luau missing tern.on('locale')")
        self.assertRegex(self.window_code, r'tern\.on\(\s*"locale"', "window.luau missing tern.on('locale')")

        # Global shortcut switched from conflicted ctrl+alt+shift+m to free ctrl+alt+shift+q
        self.assertIn('"ctrl+alt+shift+q"', self.window_code)
        self.assertNotIn('"ctrl+alt+shift+m"', self.window_code)
        self.assertIn("Ctrl+Alt+Shift+Q", self.zh["window.cmd_toggle_desc"])
        self.assertIn("Ctrl+Alt+Shift+Q", self.en["window.cmd_toggle_desc"])
        self.assertIn("Ctrl+Alt+Shift+Q", self.readme_src)
        self.assertNotIn("Ctrl+Alt+Shift+M", self.readme_src)

        # plugin.toml declares both queue and diff blocks
        blocks = self.plugin_manifest.get("blocks", [])
        block_ids = {b.get("id") for b in blocks if isinstance(b, dict)}
        self.assertIn("queue", block_ids, "plugin.toml missing queue block")
        self.assertIn("diff", block_ids, "plugin.toml missing diff block")
        diff_block = next(b for b in blocks if isinstance(b, dict) and b.get("id") == "diff")
        self.assertEqual(diff_block.get("icon"), "branch")

        # Window layout CSS covers both queue and diff glimpse surfaces
        self.assertIn("plugin.omp-merge.queue", self.window_code)
        self.assertIn("plugin.omp-merge.diff", self.window_code)
        self.assertIn("plugin.omp-merge.diff", self.css_src)

        # Diff backward compatibility for external tern_diff_block, native omp-merge.diff, and git_open route
        self.assertIn(
            'cx:new_block(custom_block, { worktree_path }, "glimpse")',
            self.window_code,
            "window.luau must keep external tern_diff_block single-arg backward compatibility",
        )
        self.assertIn('"omp-merge.diff"', self.window_code)
        self.assertIn('action == "git_open"', self.window_code)
        self.assertIn("cx.git:open", self.window_code)
        for qparam in ('"base"', '"head"', '"branch"', '"req_id"', '"repo"'):
            self.assertIn(qparam, self.window_code, f"window.luau missing diff query param {qparam}")

        # Native omp-merge.diff block and CLI contract in host.luau
        self.assertRegex(
            self.host_code,
            r'tern\.block\.define\(\s*"diff"',
            'host.luau missing tern.block.define("diff", ...)',
        )
        self.assertIn('ui.node("diff"', self.host_code)
        self.assertIn("tern-omp-merge:git_open?cwd=", self.host_code)
        self.assertIn("&branch=", self.host_code)
        self.assertIn("&req_id=", self.host_code)
        self.assertIn("&repo=", self.host_code)
        for cli_snippet in (
            '"--base=" .. base_sha',
            '"--head=" .. head_sha',
            '"--file=" .. selected_file',
        ):
            self.assertIn(cli_snippet, self.host_code, f"host.luau missing diff CLI snippet {cli_snippet}")

        # Reject guard forbids MERGING and VERIFYING in host.luau
        self.assertIn("MERGING", self.host_code)
        self.assertIn("VERIFYING", self.host_code)
        self.assertIn("can_reject_request", self.host_code)

        # Per-dir in_flight + debounce coalescing in host.luau
        self.assertIn("in_flight", self.host_code)
        self.assertIn("debounce", self.host_code)

        # CLI argument contracts in host.luau (single-arg --opt=val for string/path flags)
        for cli_snippet in (
            '"--cwd=" .. cwd',
            '"todo", "add", "--title=" .. title',
            '"todo", "assign", "--id"',
            '"todo", "assign", "--card-line"',
            '"--branch=" .. branch',
            '"todo", "unbind", "--id"',
            '"--requeue-board"',
            '"todo", "auto"',
            '"todo", "sync"',
            '"rework", "--branch=" .. branch',
            '"--feedback=" .. feedback',
            '"--direct-merge"',
            '"--note=" .. note',
            '"config", "--verify-cmd=" .. verify_cmd',
        ):
            self.assertIn(cli_snippet, self.host_code, f"host.luau missing CLI snippet {cli_snippet}")

        # Cross-link badges [T<id>] and #MR<id>
        self.assertIn("[T", self.host_code)
        self.assertIn("#MR", self.host_code)

        # Dock hints include u / n / g / t / 1-4
        for key_hint in ('"u"', '"n"', '"g"', '"t"', '"1-4"'):
            self.assertIn(key_hint, self.host_code, f"host.luau missing dock/key hint {key_hint}")

    def test_luau_bugfix_and_safety_contracts(self) -> None:
        """Static regression guards for #28 Luau call-chain bugfixes."""
        # 1. No two-arg CLI flags for user/path strings (prevents argparse SystemExit(2) on leading '-')
        for forbidden_two_arg in (
            r'"--cwd"\s*,',
            r'"--title"\s*,',
            r'"--note"\s*[,\)]',
            r'"--feedback"\s*,',
            r'"--verify-cmd"\s*,',
            r'"--branch"\s*,',
            r'"--base"\s*,',
            r'"--head"\s*,',
            r'"--file"\s*,',
        ):
            self.assertNotRegex(
                self.host_code,
                forbidden_two_arg,
                f"host.luau must use '--opt=' .. val format instead of two-arg {forbidden_two_arg}",
            )

        # 2. Userdata-safe probing in window.luau (no type(git_cx/git_api) == "table")
        self.assertNotIn('type(git_cx) == "table"', self.window_code)
        self.assertNotIn('type(git_api) == "table"', self.window_code)
        self.assertIn("git_cx.annotate", self.window_code)
        self.assertIn(".button", self.window_code)

        # 3. No cross-repo fallback `or active_snapshot` or statusbar hijack `or snap.initialized`
        self.assertNotIn("or active_snapshot", self.host_code)
        self.assertNotIn("or snap.initialized", self.host_code)

        # 4. Non-git response clears active_snapshot and caches non-git marker
        self.assertIn("is_non_git_response", self.host_code)
        self.assertIn("active_snapshot = nil", self.host_code)

        # 5. Multi-repo polling iterates deduplicated targets without single-block break
        self.assertIn("collect_poll_targets", self.host_code)

        # 6. Window IPC timeouts cover serial host CLI round-trips
        self.assertRegex(
            self.window_code,
            r"send_prompt_result[\s\S]*?timeout_ms\s*=\s*28000",
            "send_prompt_result timeout must be 28000ms",
        )
        self.assertRegex(
            self.window_code,
            r'"get_dispatchable_peers"[\s\S]*?timeout_ms\s*=\s*15000',
            "get_dispatchable_peers timeout must be 15000ms",
        )
        self.assertRegex(
            self.window_code,
            r'"toggle_pause"[\s\S]*?timeout_ms\s*=\s*28000',
            "toggle_pause timeout must be 28000ms",
        )

        # 7. Pre-check main worktree before prompt_op, detached guard, safe async render, case-insensitive command_finished
        self.assertIn("ensure_main_worktree_before_prompt", self.host_code)
        self.assertIn("safe_render_block", self.host_code)
        self.assertIn('sel_peer.branch ~= "(detached)"', self.host_code)
        self.assertIn("string.lower(ev.line)", self.host_code)
        self.assertIn("git.exe", self.host_code)
        self.assertIn("cmake.exe", self.host_code)
        q_escape_matches = re.findall(r'k == "q" or k == "escape"[\s\S]*?return true', self.host_code)
        self.assertGreaterEqual(
            len(q_escape_matches),
            2,
            "Both queue and diff q/escape handlers must return true after closing block",
        )

    def test_t_call_placeholders_match_locale_templates(self) -> None:
        """Every t('key', { ... }) call supplies all placeholders declared by the locale string."""
        call_re = re.compile(r"""\bt\(\s*(["'])([A-Za-z0-9_.-]+)\1\s*(?:,\s*\{([^}]*)\})?\s*\)""")
        for name, code in (("host.luau", self.host_code), ("window.luau", self.window_code)):
            for m in call_re.finditer(code):
                key = m.group(2)
                arg_body = m.group(3) or ""
                if key not in self.zh:
                    continue
                expected_vars = set(PLACEHOLDER_RE.findall(self.zh[key]))
                provided_vars = set(re.findall(r"\b([A-Za-z_][A-Za-z0-9_]*)\s*=", arg_body))
                self.assertEqual(
                    expected_vars,
                    provided_vars,
                    f"{name}: t('{key}') placeholder mismatch: expected={sorted(expected_vars)}, provided={sorted(provided_vars)}",
                )

    def test_luau_delimiters_and_blocks_balanced(self) -> None:
        """Basic lexical sanity check that (), [], {} are balanced in host.luau and window.luau."""
        for path, src in ((HOST_LUAU, self.host_src), (WINDOW_LUAU, self.window_src)):
            code = strip_luau_comments(src)
            # Strip string literals before counting delimiters
            no_str = re.sub(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'', '""', code)
            stack: list[str] = []
            pairs = {")": "(", "]": "[", "}": "{"}
            for ch in no_str:
                if ch in "([{":
                    stack.append(ch)
                elif ch in ")]}":
                    self.assertTrue(stack and stack[-1] == pairs[ch], f"{path.name}: unbalanced delimiter '{ch}'")
                    stack.pop()
            self.assertEqual(stack, [], f"{path.name}: unclosed delimiters {stack}")


if __name__ == "__main__":
    unittest.main()
