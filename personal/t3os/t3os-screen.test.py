#!/usr/bin/env python3
"""Runs t3os-screen.py against throwaway screens (Xvfb) and folders. Needs Xvfb and ffmpeg. Touches no T3OS and no real screen."""
import asyncio
import importlib.util
import json
import os
import pathlib
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("t3os_screen", HERE / "t3os-screen.py")
program = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(program)
ONE, TWO = "11111111-aaaa-4aaa-8aaa-111111111111", "22222222-bbbb-4bbb-8bbb-222222222222"


def free_port():
    with socket.socket() as one:
        one.bind(("127.0.0.1", 0))
        return one.getsockname()[1]


def screen(size):
    """A throwaway screen that picks its own free number."""
    read, write = os.pipe()
    process = subprocess.Popen(["Xvfb", "-displayfd", str(write), "-screen", "0", f"{size}x24", "-nolisten", "tcp"],
                               pass_fds=[write], stderr=subprocess.DEVNULL)
    os.close(write)
    with os.fdopen(read) as said:
        return process, f":{said.readline().strip()}"


class Panel:
    def __init__(self, port, ask):
        self.socket = socket.create_connection(("127.0.0.1", port), 5)
        self.socket.settimeout(8)
        self.socket.sendall(ask if isinstance(ask, bytes) else json.dumps(ask).encode() + b"\n")
        self.file = self.socket.makefile("rb")

    def next(self):
        head = self.file.read(17)
        if len(head) < 17:
            return None
        length, kind, generation, _ = struct.unpack(">IBIQ", head)
        body = self.file.read(length - 13)
        return kind, generation, body if kind == program.IMAGE else json.loads(body)

    def until(self, kind, state=None):
        while (one := self.next()) is not None:
            if one[0] == kind and (state is None or one[2]["state"] == state):
                return one
        raise AssertionError("the program hung up")

    def close(self):
        self.file.close()
        self.socket.close()


def captures(of):
    """How many ffmpegs the program has running."""
    said = subprocess.run(["ps", "--ppid", str(of), "-o", "comm="], capture_output=True, text=True).stdout
    return said.split().count("ffmpeg")


class Running(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = tempfile.TemporaryDirectory()
        cls.spaces = pathlib.Path(cls.folder.name)
        cls.screens = [screen("800x600"), screen("2000x1000")]
        cls.port = free_port()
        cls.process = subprocess.Popen([sys.executable, HERE / "t3os-screen.py"], stdout=subprocess.PIPE, text=True,
                                       env={**os.environ, "DISPLAY": ":31998", "T3OS_SCREEN_PORT": str(cls.port), "T3OS_SCREEN_SPACES": cls.folder.name})
        cls.process.stdout.readline()

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate()
        assert cls.process.wait(10) == 0
        cls.process.stdout.close()
        for process, _ in cls.screens:
            process.terminate()
            process.wait(10)
        cls.folder.cleanup()

    def setUp(self):
        self.panels = []

    def tearDown(self):
        for panel in self.panels:
            panel.close()
        for file in self.spaces.iterdir():
            file.unlink()

    def panel(self, ask):
        self.panels.append(Panel(self.port, ask))
        return self.panels[-1]

    def give(self, session, which):
        (self.spaces / session).write_text(self.screens[which][1] + "\n")

    def test_says_that_it_is_here(self):
        panel = self.panel({"v": 1, "probe": True})
        self.assertEqual(panel.next()[2], {"state": "idle"})
        self.assertIsNone(panel.next())

    def test_shows_only_the_screen_of_the_session_that_was_asked_for(self):
        self.give(ONE, 0)
        self.give(TWO, 1)
        for session, size in ((ONE, (800, 600)), (TWO, (1600, 800))):
            panel = self.panel({"v": 1, "sessions": [session]})
            config = panel.until(program.CONFIG)[2]
            self.assertEqual((config["width"], config["height"]), size)
            picture = panel.until(program.IMAGE)[2]
            self.assertEqual((picture[:2], picture[-2:]), (b"\xff\xd8", b"\xff\xd9"))
            self.assertEqual(program.size_of(picture), size)

    def test_the_first_session_that_has_a_screen_is_shown(self):
        self.give(TWO, 0)
        self.assertEqual(self.panel({"v": 1, "sessions": [ONE, TWO]}).until(program.CONFIG)[2]["width"], 800)

    def test_waits_for_a_screen_and_notices_when_it_goes(self):
        panel = self.panel({"v": 1, "sessions": [ONE]})
        panel.until(program.STATUS, "idle")
        self.assertEqual(captures(self.process.pid), 0)
        self.give(ONE, 0)
        panel.until(program.IMAGE)
        (self.spaces / ONE).unlink()
        panel.until(program.STATUS, "idle")
        self.assertEqual(captures(self.process.pid), 0)

    def test_the_screen_of_a_resting_agent_is_still_shown(self):
        self.give(ONE, 0)
        self.give(f"{TWO}.7", 1)
        self.assertEqual(self.panel({"v": 1, "sessions": [TWO]}).until(program.CONFIG)[2]["width"], 1600)
        self.assertEqual(self.panel({"v": 1, "sessions": [TWO, ONE]}).until(program.CONFIG)[2]["width"], 800)

    def test_the_capture_has_no_display_in_its_environment(self):
        self.give(ONE, 0)
        self.panel({"v": 1, "sessions": [ONE]}).until(program.IMAGE)
        child = subprocess.run(["ps", "--ppid", str(self.process.pid), "-o", "pid="], capture_output=True, text=True).stdout.split()[0]
        self.assertNotIn(b"\0DISPLAY=", b"\0" + pathlib.Path(f"/proc/{child}/environ").read_bytes())

    def test_a_session_that_gets_another_screen_is_followed(self):
        self.give(ONE, 0)
        panel = self.panel({"v": 1, "sessions": [ONE]})
        self.assertEqual(panel.until(program.CONFIG)[1:][1]["width"], 800)
        self.give(ONE, 1)
        self.assertEqual(panel.until(program.CONFIG)[2]["width"], 1600)

    def test_a_dead_screen_is_said_and_not_shown(self):
        (self.spaces / ONE).write_text(":31999\n")
        self.assertIn(":31999", self.panel({"v": 1, "sessions": [ONE]}).until(program.STATUS, "unavailable")[2]["detail"])

    def test_a_still_screen_sends_one_picture(self):
        self.give(ONE, 0)
        panel = self.panel({"v": 1, "sessions": [ONE]})
        panel.until(program.IMAGE)
        panel.socket.settimeout(3)
        with self.assertRaises(TimeoutError):
            panel.until(program.IMAGE)

    def test_nothing_is_captured_when_nobody_watches(self):
        self.give(ONE, 0)
        panel = self.panel({"v": 1, "sessions": [ONE]})
        panel.until(program.IMAGE)
        self.assertEqual(captures(self.process.pid), 1)
        panel.close()
        self.panels.remove(panel)
        end = time.monotonic() + 5
        while captures(self.process.pid) and time.monotonic() < end:
            time.sleep(0.1)
        self.assertEqual(captures(self.process.pid), 0)

    def test_hangs_up_on_what_it_does_not_know(self):
        self.give(ONE, 0)
        for ask in (b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n", b"{}\n", b"[" * 5000 + b"\n", b"x" * 20000 + b"\n",
                    {"v": 2, "sessions": [ONE]}, {"v": 1, "sessions": []}, {"v": 1, "sessions": ["../" + ONE]}, {"v": 1, "sessions": ONE}):
            panel = self.panel(ask)
            try:
                self.assertIsNone(panel.next(), ask)
            except ConnectionResetError:
                pass

    def test_too_many_panels_are_told_so(self):
        for _ in range(program.WATCHERS):
            self.panel({"v": 1, "sessions": [ONE]}).until(program.STATUS, "idle")
        self.panel({"v": 1, "sessions": [ONE]}).until(program.STATUS, "unavailable")


class Accounts(unittest.TestCase):
    def test_only_our_own_user_is_let_in(self):
        with socket.create_server(("127.0.0.1", 0)) as server, socket.create_connection(server.getsockname()) as client:
            with server.accept()[0] as accepted:
                ends = accepted.getsockname(), client.getsockname()
                self.assertTrue(program.from_own_user(*ends))
                with unittest.mock.patch.object(os, "getuid", return_value=os.getuid() + 1):
                    self.assertFalse(program.from_own_user(*ends))
                self.assertFalse(program.from_own_user(ends[0], ("127.0.0.1", 1)))


class Silence(unittest.IsolatedAsyncioTestCase):
    async def test_a_panel_that_falls_silent_is_let_go(self):
        with unittest.mock.patch.object(program, "SILENT", 0.3):
            reader = asyncio.StreamReader()
            watched = asyncio.create_task(program.until_gone(reader))
            for _ in range(4):
                await asyncio.sleep(0.15)
                reader.feed_data(b"\n")
            self.assertFalse(watched.done())
            with self.assertRaises(asyncio.TimeoutError):
                await watched


class Files(unittest.TestCase):
    def test_reads_only_plain_files_with_a_screen_name(self):
        with tempfile.TemporaryDirectory() as folder:
            program.SPACES, before = folder, program.SPACES
            self.addCleanup(setattr, program, "SPACES", before)
            place = pathlib.Path(folder)
            (place / "elsewhere").write_text(":5")
            (place / ONE).symlink_to(place / "elsewhere")
            self.assertIsNone(program.display_of([ONE]))
            (place / ONE).unlink()
            os.mkfifo(place / ONE)
            self.assertIsNone(program.display_of([ONE]))
            (place / ONE).unlink()
            for text, shown in ((":104\n", ":104"), ("host:0", None), (":1 -vf x", None), ("", None)):
                (place / ONE).write_text(text)
                self.assertEqual(program.display_of([ONE]), shown)
            (place / ONE).unlink()
            for other in (f"{ONE}.x", f"{ONE}x.1", f"x{ONE}.1"):
                (place / other).write_text(":9")
            self.assertIsNone(program.display_of([ONE]))

    def test_cuts_pictures_out_of_a_broken_up_stream(self):
        whole = b"\xff\xd8one\xff\xd9\xff\xd8two\xff\xd9"
        buffer, got = bytearray(), []
        for byte in whole:
            buffer.append(byte)
            got += program.take_pictures(buffer)
        self.assertEqual(got, [b"\xff\xd8one\xff\xd9", b"\xff\xd8two\xff\xd9"])


if __name__ == "__main__":
    unittest.main()
