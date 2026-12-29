import importlib.util
from pathlib import Path
import tempfile
import unittest


REPO_ROOT = Path(__file__).resolve().parent.parent
AGY_SESSION_PATH = REPO_ROOT / "scripts" / "agy_session.py"


def _load_agy_session():
    spec = importlib.util.spec_from_file_location("agy_session", AGY_SESSION_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


agy_session = _load_agy_session()


class TestAgySession(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="test-agy-session-")
        self.tmp_dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_log(self, name: str, content: bytes) -> Path:
        p = self.tmp_dir / name
        p.write_bytes(content)
        return p

    def test_empty_log_raises_clear_runtime_error_not_value_error(self) -> None:
        log = self._write_log("acp-server-20261229_120000-1234.log", b"")
        with self.assertRaises(RuntimeError) as ctx:
            agy_session._current_session(log)
        self.assertIn("ACP session log is empty; waiting for initialization", str(ctx.exception))

    def test_created_conversation_extracts_lowercase_uuid(self) -> None:
        sid = "12345678-1234-4123-8123-123456789abc"
        log = self._write_log(
            "created.log",
            (
                f"I1229 16:04:58.123456   4210 server.go:88] Created conversation {sid} (backend=local)\n"
            ).encode("utf-8"),
        )
        self.assertEqual(agy_session._current_session(log), f"agy:{sid}")

    def test_uppercase_uuid_is_accepted_and_normalized_lowercase(self) -> None:
        raw_sid = "ABCDEF01-2345-4678-9ABC-DEF012345678"
        log = self._write_log(
            "upper.log",
            (
                f"I1229 16:04:58.123456   4210 server.go:88] Created conversation {raw_sid} (backend=local)\n"
            ).encode("utf-8"),
        )
        self.assertEqual(agy_session._current_session(log), f"agy:{raw_sid.lower()}")

    def test_resumed_and_active_conversation_on_same_worker(self) -> None:
        sid = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
        log = self._write_log(
            "resume.log",
            (
                f"I1229 16:05:01.000001   7788 session_handlers.go:42] Loading/Resuming session: {sid}, cwd: C:\\repo\n"
                f"I1229 16:05:01.050000   7788 server.go:110] GetConversationDetail: found conversation {sid} (active=true)\n"
            ).encode("utf-8"),
        )
        self.assertEqual(agy_session._current_session(log), f"agy:{sid}")

    def test_resumed_without_active_found_or_mismatched_worker_not_ready(self) -> None:
        sid = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"
        log_unconfirmed = self._write_log(
            "resume_pending.log",
            f"I1229 16:05:01.000001   7788 session_handlers.go:42] Loading/Resuming session: {sid}, cwd: C:\\repo\n".encode(
                "utf-8"
            ),
        )
        with self.assertRaises(RuntimeError) as ctx1:
            agy_session._current_session(log_unconfirmed)
        self.assertIn("not ready", str(ctx1.exception))

        log_wrong_worker = self._write_log(
            "resume_wrong_worker.log",
            (
                f"I1229 16:05:01.000001   7788 session_handlers.go:42] Loading/Resuming session: {sid}, cwd: C:\\repo\n"
                f"I1229 16:05:01.050000   9999 server.go:110] GetConversationDetail: found conversation {sid} (active=true)\n"
            ).encode("utf-8"),
        )
        with self.assertRaises(RuntimeError) as ctx2:
            agy_session._current_session(log_wrong_worker)
        self.assertIn("not ready", str(ctx2.exception))

    def test_conversation_switch_clears_previous_until_confirmed(self) -> None:
        sid_a = "11111111-1111-4111-8111-111111111111"
        sid_b = "22222222-2222-4222-8222-222222222222"
        log_switching = self._write_log(
            "switch_pending.log",
            (
                f"I1229 16:04:58.123456   4210 server.go:88] Created conversation {sid_a} (backend=local)\n"
                f"I1229 16:05:10.000001   4210 session_handlers.go:42] Loading/Resuming session: {sid_b}, cwd: C:\\repo\n"
            ).encode("utf-8"),
        )
        with self.assertRaises(RuntimeError):
            agy_session._current_session(log_switching)

        log_switched = self._write_log(
            "switch_done.log",
            (
                f"I1229 16:04:58.123456   4210 server.go:88] Created conversation {sid_a} (backend=local)\n"
                f"I1229 16:05:10.000001   4210 session_handlers.go:42] Loading/Resuming session: {sid_b}, cwd: C:\\repo\n"
                f"I1229 16:05:10.100001   4210 server.go:110] GetConversationDetail: found conversation {sid_b} (active=true)\n"
            ).encode("utf-8"),
        )
        self.assertEqual(agy_session._current_session(log_switched), f"agy:{sid_b}")

    def test_non_empty_unready_log_and_invalid_uuid(self) -> None:
        log_noise = self._write_log("noise.log", b"I1229 16:00:00.000001 1234 main.go:10] ACP server booting\n")
        with self.assertRaises(RuntimeError) as ctx_noise:
            agy_session._current_session(log_noise)
        self.assertIn("not ready", str(ctx_noise.exception))

        log_bad_id = self._write_log(
            "bad_id.log",
            b"I1229 16:04:58.123456   4210 server.go:88] Created conversation not-a-valid-uuid (backend=local)\n",
        )
        with self.assertRaises(RuntimeError) as ctx_bad:
            agy_session._current_session(log_bad_id)
        self.assertIn("Invalid ACP session ID", str(ctx_bad.exception))


if __name__ == "__main__":
    unittest.main()
