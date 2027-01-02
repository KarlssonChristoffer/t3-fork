#!/usr/bin/env python3
"""Shows an agent's own T3OS screen to the "Computer" panel in T3 Code.

T3OS gives every agent session a screen (X display) when it first needs one, and writes its name in /tmp/t3os-spaces/by-key/<session id>.
When the agent rests, the file is called <session id>.<number> and the screen is kept for up to 30 minutes, so that one is shown too. The panel reaches
this program through the tunnel that T3's server already has (/api/preview/tunnel), so T3's own login decides who gets here.
It listens on 127.0.0.1 only, captures a screen only while somebody watches it, and takes no input: watching is all it can do.

The panel sends one line of JSON:   {"v":1,"sessions":["<session id>",...]}   the first one that has a screen is shown
                              or:   {"v":1,"probe":true}                      is the program here?
The answer is records in the format of pingdotgg/t3code#54979 (packages/contracts/src/surface.ts):
  u32be length of what follows | u8 type | u32be generation | u64be microseconds | payload
"""
import asyncio
import json
import os
import re
import signal
import socket
import stat
import struct
import sys
import time

PORT = int(os.environ.get("T3OS_SCREEN_PORT", 47810))
SPACES = os.environ.get("T3OS_SCREEN_SPACES", "/tmp/t3os-spaces/by-key")
FPS = 8
WIDEST = 1600
QUALITY = 5            # ffmpeg's scale: 2 is best, 31 is worst
LOOK_AGAIN = 2         # seconds between looks at which screen the session has
SAY_ALIVE = 10         # seconds; a screen where nothing moves sends no pictures
FIRST_LINE = 5         # seconds
STALLED = 30           # seconds a viewer may take no data before it is let go
SILENT = 35            # seconds without a sign of life from the panel, such as when its laptop sleeps
WATCHERS = 6
BIGGEST_PICTURE = 8 * 1024 * 1024

CONFIG, IMAGE, STATUS = 1, 5, 6
SESSION = re.compile(r"[A-Za-z0-9-]{1,64}")      # as in T3OS itself
RESTING = re.compile(r"[0-9]{1,4}")
DISPLAY = re.compile(r":[0-9]{1,5}")


def record(kind, generation, payload):
    return struct.pack(">IBIQ", 13 + len(payload), kind, generation, time.time_ns() // 1000) + payload


def status(generation, state, detail=None):
    return record(STATUS, generation, json.dumps({"state": state, **({"detail": detail} if detail else {})}).encode())


def read_request(line):
    """The sessions asked for, [] for a probe, or None for anything else, such as a web page that tries the port with HTTP."""
    try:
        asked = json.loads(line)
    except (ValueError, RecursionError):
        return None
    if not isinstance(asked, dict) or asked.get("v") != 1:
        return None
    if asked.get("probe") is True:
        return []
    sessions = asked.get("sessions")
    if not isinstance(sessions, list) or not 0 < len(sessions) <= 16:
        return None
    return sessions if all(isinstance(one, str) and SESSION.fullmatch(one) for one in sessions) else None


def display_of(sessions):
    """The screen of the first session that has one. /tmp is open to all, so only files of our own user count."""
    try:
        names = os.listdir(SPACES)
    except OSError:
        return None
    resting = [name for session in sessions for name in sorted(names)
               if name.startswith(session + ".") and RESTING.fullmatch(name[len(session) + 1:])]
    for name in [*(session for session in sessions if session in names), *resting]:
        try:
            file = os.open(os.path.join(SPACES, name), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except OSError:
            continue
        with open(file, "rb") as opened:
            about = os.fstat(file)
            if not stat.S_ISREG(about.st_mode) or about.st_uid != os.getuid():
                continue
            display = opened.read(64).decode("ascii", "replace").strip()
        if DISPLAY.fullmatch(display):
            return display
    return None


def from_own_user(here, peer):
    """Whether our own user opened the connection: 127.0.0.1 is open to every account on the computer. T3's desktop app
    guards its own local ports the same way (LoopbackTunnel.ts)."""
    def ends(address):
        ip = f"{int.from_bytes(socket.inet_aton(address[0]), sys.byteorder):08X}"
        return {f"{ip}:{address[1]:04X}", f"0000000000000000FFFF0000{ip}:{address[1]:04X}"}
    theirs, ours = ends(peer), ends(here)
    for table in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(table) as rows:
                for row in rows:
                    column = row.split()
                    if column[1] in theirs and column[2] in ours:
                        return int(column[7]) == os.getuid()
        except OSError:
            continue
    return False


def take_pictures(buffer):
    """Cuts whole JPEGs out of ffmpeg's stream and leaves the rest in `buffer`. FF D9 can't occur inside one: JPEG escapes FF."""
    pictures = []
    while (end := buffer.find(b"\xff\xd9")) >= 0:
        pictures.append(bytes(buffer[:end + 2]))
        del buffer[:end + 2]
    return pictures


def size_of(picture):
    """Width and height from the JPEG's own header."""
    at = 2
    while at + 9 <= len(picture) and picture[at] == 0xFF:
        if picture[at + 1] in (0xC0, 0xC1, 0xC2):
            height, width = struct.unpack(">HH", picture[at + 5:at + 9])
            return width, height
        at += 2 + struct.unpack(">H", picture[at + 2:at + 4])[0]
    return None


class Watcher:
    """One open panel. Holds at most one picture that is waiting: a slow line gets fewer pictures, never old ones."""

    def __init__(self, sessions, writer):
        self.sessions, self.writer = sessions, writer
        self.generation = 0
        self.news, self.picture = [], None
        self.said, self.last_status = None, status(0, "idle")
        self.ready = asyncio.Event()

    def say(self, *records):
        self.news.extend(records)
        self.ready.set()

    async def send(self):
        while True:
            try:
                await asyncio.wait_for(self.ready.wait(), SAY_ALIVE)
            except asyncio.TimeoutError:
                # An empty status would read as news. The panel takes any record as a sign of life.
                self.news.append(self.last_status)
            self.ready.clear()
            out, self.news, self.picture = [*self.news, *([self.picture] if self.picture else [])], [], None
            self.writer.write(b"".join(out))
            await asyncio.wait_for(self.writer.drain(), STALLED)

    def tell(self, state, detail=None):
        said = (state, detail)
        if said != self.said:
            self.said, self.last_status = said, status(self.generation, state, detail)
            self.say(self.last_status)

    async def watch(self):
        while True:
            display = display_of(self.sessions)
            if display is None:
                self.picture = None
                self.tell("idle")
                await asyncio.sleep(LOOK_AGAIN)
                continue
            self.generation += 1
            if not await self.capture(display):
                self.tell("unavailable", f"The screen {display} could not be read.")
            await asyncio.sleep(LOOK_AGAIN)

    async def capture(self, display):
        """Shows `display` until the session has another screen or none. False when not one picture came."""
        ffmpeg = await asyncio.create_subprocess_exec(
            # One thread each: with one per processor core, six panels filled the service's memory.
            "ffmpeg", "-nostdin", "-loglevel", "error", "-filter_threads", "1", "-threads", "1", "-f", "x11grab", "-framerate", str(FPS), "-i", display,
            "-vf", f"scale='min({WIDEST},iw)':-2", "-c:v", "mjpeg", "-threads", "1", "-q:v", str(QUALITY), "-f", "image2pipe", "-",
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            # T3OS stops whatever has a screen's DISPLAY in its environment when it takes the screen away.
            env={name: value for name, value in os.environ.items() if name != "DISPLAY"})
        reading = asyncio.create_task(self.read(ffmpeg.stdout))
        try:
            while display_of(self.sessions) == display:
                done, _ = await asyncio.wait({reading}, timeout=LOOK_AGAIN)
                if done:
                    return reading.result()
            return True
        finally:
            reading.cancel()
            if ffmpeg.returncode is None:
                ffmpeg.kill()
            await ffmpeg.wait()

    async def read(self, pipe):
        buffer, last, size = bytearray(), None, None
        while chunk := await pipe.read(256 * 1024):
            buffer += chunk
            for picture in take_pictures(buffer):
                # A still screen gives the same bytes again and again.
                if picture == last:
                    continue
                last = picture
                if (now := size_of(picture)) and now != size:
                    size = now
                    self.say(record(CONFIG, self.generation, json.dumps({
                        "version": 1, "surface": "computer", "streamId": "computer:t3os", "codec": "jpeg",
                        "width": size[0], "height": size[1], "maxFps": FPS, "mimeType": "image/jpeg"}).encode()))
                self.tell("live")
                self.picture = record(IMAGE, self.generation, picture)
                self.ready.set()
            if len(buffer) > BIGGEST_PICTURE:
                return False
        return last is not None


async def until_gone(reader):
    """Ends when the panel closes or falls silent. Nothing it sends after its request is read as a command."""
    while await asyncio.wait_for(reader.read(64), SILENT):
        pass


watching = set()


async def serve(reader, writer):
    me = asyncio.current_task()
    tasks = []
    try:
        if not from_own_user(writer.get_extra_info("sockname"), writer.get_extra_info("peername")):
            return
        line = await asyncio.wait_for(reader.readline(), FIRST_LINE)
        sessions = read_request(line)
        if sessions is None:
            return
        if not sessions:
            writer.write(status(0, "idle"))
            await writer.drain()
            return
        if len(watching) >= WATCHERS:
            writer.write(status(0, "unavailable", "Too many panels show screens from this computer."))
            await writer.drain()
            return
        watching.add(me)
        watcher = Watcher(sessions, writer)
        tasks = [asyncio.create_task(until_gone(reader)), asyncio.create_task(watcher.watch()), asyncio.create_task(watcher.send())]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    except (asyncio.TimeoutError, ConnectionError, ValueError):
        pass
    finally:
        watching.discard(me)
        for task in tasks:
            task.cancel()
        for ended in await asyncio.gather(*tasks, return_exceptions=True):
            if isinstance(ended, Exception) and not isinstance(ended, (ConnectionError, asyncio.TimeoutError)):
                print(f"t3os-screen: {type(ended).__name__}: {ended}", file=sys.stderr, flush=True)
        if tasks:
            writer.transport.abort()  # close() would wait for a stalled viewer to take its last picture
        else:
            writer.close()


async def main():
    stop = asyncio.Event()
    for one in (signal.SIGTERM, signal.SIGINT):
        asyncio.get_running_loop().add_signal_handler(one, stop.set)
    server = await asyncio.start_server(serve, "127.0.0.1", PORT, limit=8192)
    print(f"t3os-screen: on 127.0.0.1:{PORT}", flush=True)
    await stop.wait()
    server.close()
    for one in list(watching):
        one.cancel()
    await asyncio.gather(*watching, return_exceptions=True)


if __name__ == "__main__":
    asyncio.run(main())
