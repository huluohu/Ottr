"""Disposable loopback-only SSH server for the hosted job's real zsh PTY."""
import asyncio
import fcntl
import os
from pathlib import Path
import secrets
import signal
import struct
import subprocess
import termios

import asyncssh

root = Path(os.environ["RUNNER_TEMP"])
home = root / "fixture"
home.mkdir(mode=0o700, exist_ok=True)
password = os.environ.pop("OTTR_DRIVER_LOCAL_TEST")
shell_env = dict(HOME=str(home), ZDOTDIR=str(home), SHELL="/bin/zsh",
                 TERM="xterm-256color", PATH="/usr/bin:/bin", LANG="en_US.UTF-8",
                 HISTFILE=str(home/"history"))
sessions = set()


class Terminal(asyncssh.SSHServerSession):
    fd = None
    program = None
    size = (80, 24)

    def connection_made(self, channel):
        self.channel = channel

    def pty_requested(self, term_type, term_size, term_modes):
        self.size = term_size[:2]
        return True

    def terminal_size_changed(self, width, height, *unused):
        self.size = (width, height)
        if self.fd is not None:
            fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", height, width, 0, 0))

    def shell_requested(self):
        return True

    def exec_requested(self, command):
        # Only the shell discovery commands are available. The client uses its
        # own inline shell-integration fallback when file setup is denied.
        if command not in ("echo $SHELL", "command -v stty", "echo $LANG"):
            return False
        self.program = command
        return True

    def session_started(self):
        if self.program:
            result = subprocess.run(["/bin/zsh", "-fc", self.program], cwd=home,
                                    env=shell_env, capture_output=True, timeout=5)
            self.channel.write(result.stdout)
            self.channel.exit(result.returncode)
            return
        self.loop = asyncio.get_running_loop()
        self.pid, self.fd = os.forkpty()
        if self.pid == 0:
            os.chdir(home)
            os.execve("/bin/zsh", ["zsh", "-i"], shell_env)
        sessions.add(self)
        self.terminal_size_changed(*self.size)
        self.loop.add_reader(self.fd, self.read_output)

    def read_output(self):
        try:
            chunk = os.read(self.fd, 32768)
        except OSError:
            chunk = b""
        if not chunk:
            self.close()
            return
        delay = 0.15 if (root/"slow").exists() else 0
        self.loop.call_later(delay, self.deliver, chunk)

    def deliver(self, chunk):
        if self.fd is not None:
            self.channel.write(chunk)

    def data_received(self, data, datatype):
        if self.fd is not None:
            os.write(self.fd, data)

    def connection_lost(self, exc):
        self.close()

    def close(self):
        if self.fd is None:
            return
        sessions.discard(self)
        self.loop.remove_reader(self.fd)
        os.close(self.fd)
        self.fd = None
        try:
            os.kill(self.pid, signal.SIGHUP)
        except ProcessLookupError:
            pass
        self.channel.close()


class Server(asyncssh.SSHServer):
    def begin_auth(self, username):
        return True

    def password_auth_supported(self):
        return True

    def validate_password(self, username, supplied):
        return username == "synthetic" and secrets.compare_digest(supplied, password)

    def session_requested(self):
        return Terminal()


async def main():
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, stop.set)
    key = asyncssh.generate_private_key("ssh-ed25519")
    async with asyncssh.listen("127.0.0.1", 2222, server_factory=Server,
                               server_host_keys=[key], encoding=None,
                               line_editor=False) as listener:
        assert list(listener.get_addresses()) == [("127.0.0.1", 2222)]
        (root/"ready").touch()
        await stop.wait()
        for session in list(sessions):
            session.close()


if __name__ == "__main__":
    asyncio.run(main())
