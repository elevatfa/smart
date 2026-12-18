from __future__ import annotations

import ast
import asyncio
import contextlib
import getpass
import warnings
import importlib.metadata
import importlib.util
import io
import math
import operator
import os
import random
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from pathlib import Path

TOKEN = ""  # Completează doar local; nu trimite tokenul în chat.
ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
ARHIVA_DIR = ROOT / "arhiva"
STARTED_AT = time.monotonic()
CURRENT_PREFIX = os.environ.get("PREFIX", "~")
PRESENCE_APP_ID = int(os.environ.get("PRESENCE_APP_ID", "1523059091222827078"))
PLATFORM_PRESENCES = {
    "twitch": {
        "name": "Twitch",
        "kind": "stream",
        "image": "https://upload.wikimedia.org/wikipedia/commons/thumb/d/d3/Twitch_Glitch_Logo_Purple.svg/250px-Twitch_Glitch_Logo_Purple.svg.png",
    },
    "youtube": {
        "name": "YouTube",
        "kind": "watching",
        "image": "https://upload.wikimedia.org/wikipedia/commons/thumb/0/09/YouTube_full-color_icon_%282017%29.svg/250px-YouTube_full-color_icon_%282017%29.svg.png",
    },
    "spotify": {
        "name": "Spotify",
        "kind": "listening",
        "image": "https://upload.wikimedia.org/wikipedia/commons/thumb/8/84/Spotify_icon.svg/250px-Spotify_icon.svg.png",
    },
    "crunchyroll": {
        "name": "Crunchyroll",
        "kind": "watching",
        "image": "https://www.crunchyroll.com/build/assets/img/favicons/favicon-96x96.png",
    },
}
FFMPEG = os.environ.get("FFMPEG_PATH", "ffmpeg")
MP3_MAX_BYTES = 24 * 1024 * 1024
MP3_DOWNLOAD_MAX_BYTES = 60 * 1024 * 1024
NOTEPAD_MAX_BYTES = 10 * 1024 * 1024
IMPORT_TOTAL_MAX_BYTES = 100 * 1024 * 1024
AFKCHECK_NOTES_FILE = DATA_DIR / "afkcheck_notepad.txt"
AFKCHECK_DEFAULT_PHRASES = (
    "I'm here.",
    "I'm active, not AFK.",
    "Yes, I'm here.",
)


WHITELIST_FILE = DATA_DIR / "whitelist.txt"


class Whitelist:
    """User IDs allowed to run every command remotely, without hosting the script.

    A whitelisted user only needs to write a command with the script prefix in any
    chat shared with the running account; the command executes on this account.
    """

    def __init__(self):
        self._ids: set[int] = set()
        self.load()

    def load(self) -> None:
        try:
            text = WHITELIST_FILE.read_text(encoding="utf-8")
        except OSError:
            return
        self._ids = {int(value) for value in re.findall(r"\d{15,25}", text)}

    def save(self) -> None:
        DATA_DIR.mkdir(exist_ok=True)
        WHITELIST_FILE.write_text(
            "\n".join(str(i) for i in sorted(self._ids)) + ("\n" if self._ids else ""),
            encoding="utf-8",
        )

    def contains(self, user_id: int) -> bool:
        return user_id in self._ids

    def add(self, user_id: int) -> bool:
        if user_id in self._ids:
            return False
        self._ids.add(user_id)
        self.save()
        return True

    def remove(self, user_id: int) -> bool:
        if user_id not in self._ids:
            return False
        self._ids.discard(user_id)
        self.save()
        return True

    def clear(self) -> int:
        count = len(self._ids)
        self._ids.clear()
        self.save()
        return count

    def lines(self) -> list[str]:
        return [str(i) for i in sorted(self._ids)]


WHITELIST = Whitelist()



# Diagnostic local: numai câmpuri controlate, niciodată corpuri HTTP sau tokenuri.
import json
import logging
import platform
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler

class StartupDiagnostics:
    def __init__(self, root):
        self.started = time.monotonic()
        self.logger = logging.getLogger("swag.startup.safe")
        self.logger.setLevel(logging.INFO)
        self.logger.propagate = False
        for old in self.logger.handlers[:]:
            self.logger.removeHandler(old)
            old.close()
        stream = logging.StreamHandler()
        stream.setFormatter(logging.Formatter("%(message)s"))
        self.logger.addHandler(stream)
        try:
            path = root / "startup-diagnostics.log"
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            os.fchmod(fd, 0o600)
            os.close(fd)
            handler = RotatingFileHandler(path, maxBytes=524288, backupCount=2, encoding="utf-8")
            handler.setFormatter(logging.Formatter("%(message)s"))
            self.logger.addHandler(handler)
        except OSError:
            self.emit("log_file_unavailable")

    def emit(self, event, **fields):
        # Callers use fixed labels. Never pass messages, URLs, bodies or credentials.
        entry = {"utc": datetime.now(timezone.utc).isoformat(),
                 "elapsed_s": round(time.monotonic() - self.started, 3), "event": event}
        entry.update(fields)
        self.logger.info(json.dumps(entry, ensure_ascii=False))

    def failure(self, event, error, **fields):
        fields["exception"] = type(error).__name__
        for name in ("status", "code"):
            value = getattr(error, name, None)
            if type(value) is int:
                fields[name] = value
        frames = []
        tb = error.__traceback__
        while tb:
            frames.append({"file": Path(tb.tb_frame.f_code.co_filename).name,
                           "function": tb.tb_frame.f_code.co_name, "line": tb.tb_lineno})
            tb = tb.tb_next
        fields["stack"] = frames[-16:]
        # No exception text/cause, source lines, frame locals or response contents.
        self.emit(event, **fields)

    def environment(self):
        versions = {}
        for package in ("discord.py-self", "discord.py", "py-cord", "discord", "aiohttp", "PyNaCl"):
            try:
                versions[package] = importlib.metadata.version(package)
            except importlib.metadata.PackageNotFoundError:
                versions[package] = "absent"
        self.emit("environment", python=platform.python_version(), system=platform.system(),
                  packages=versions, proxy_configured=any(os.environ.get(k) for k in
                  ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy")))

DIAGNOSTICS = None

def diagnostic(event, error=None, **fields):
    if DIAGNOSTICS is not None:
        if error is None:
            DIAGNOSTICS.emit(event, **fields)
        else:
            DIAGNOSTICS.failure(event, error, **fields)

def token_source():
    if TOKEN.strip():
        return "TOKEN_in_script"
    if os.environ.get("DISCORD_TOKEN", "").strip():
        return "DISCORD_TOKEN_environment"
    if (ROOT / "token.txt").is_file():
        return "token.txt_local"
    return "not_configured"

def terminal_auth_failure(error, discord_module):
    return (isinstance(error, discord_module.LoginFailure)
            or getattr(error, "status", None) == 401
            or getattr(error, "code", None) in (4004, 50014))

def install_safe_library_logging():
    class SafeLibraryHandler(logging.Handler):
        def emit(self, record):
            if record.exc_info and record.exc_info[1]:
                diagnostic("library_exception", error=record.exc_info[1],
                           library=record.name, level=record.levelname)
            else:
                # Do not format third-party messages: they can contain credentials/payloads.
                diagnostic("library_warning", library=record.name, level=record.levelname)
    for name in ("discord", "discord.http", "discord.gateway", "discord.client", "discord.state",
                 "discord.voice_state", "discord.voice_client", "discord.player", "swag.voice", "swag.commands", "asyncio"):
        logger = logging.getLogger(name)
        for old in logger.handlers[:]:
            logger.removeHandler(old)
            old.close()
        logger.addHandler(SafeLibraryHandler())
        logger.setLevel(logging.WARNING)
        logger.propagate = False

def observe_http(client, index):
    original = client.http.request
    counter = 0
    async def request(route, *args, **kwargs):
        nonlocal counter
        counter += 1
        request_number = counter
        # Classify only known template paths; never log actual paths, IDs or query strings.
        template = getattr(route, "path", "")
        endpoint = ("current_user" if template == "/users/@me" else
                    "gateway" if template in ("/gateway", "/gateway/bot") else "other")
        method = getattr(route, "method", "")
        method = method if method in ("GET", "POST", "PATCH", "PUT", "DELETE") else "other"
        diagnostic("http_begin", index=index, request=request_number, endpoint=endpoint, method=method)
        start = time.monotonic()
        try:
            result = await original(route, *args, **kwargs)
        except Exception as error:
            diagnostic("http_failure", error=error, index=index, request=request_number,
                       endpoint=endpoint, duration_ms=round((time.monotonic()-start)*1000))
            raise
        diagnostic("http_success", index=index, request=request_number, endpoint=endpoint,
                   duration_ms=round((time.monotonic()-start)*1000))
        return result
    client.http.request = request


def normalize_token(value: str) -> str:
    """Curăță doar ambalajul copiat; nu afișează niciodată credentialul."""
    value = value.strip().lstrip("\ufeff").strip()
    for _ in range(3):
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"', "`"):
            value = value[1:-1].strip()
        elif value.lower().startswith("authorization:"):
            value = value.split(":", 1)[1].strip()
        elif value.lower().startswith("bearer "):
            value = value[7:].strip()
        else:
            break
    if value.lower().startswith("bot "):
        raise ValueError("Acest script cere un token de cont, nu autentificare de bot. Nu publica tokenul.")
    if any(character.isspace() for character in value):
        raise ValueError("Introdu o singură valoare, fără spații sau rânduri în interior. Nu trimite tokenul în chat.")
    return value


def resolve_token() -> str:
    value = TOKEN
    if not value.strip():
        value = os.environ.get("DISCORD_TOKEN", "")
    if not value.strip():
        token_file = ROOT / "token.txt"
        if token_file.is_file():
            try:
                value = token_file.read_text(encoding="utf-8-sig")
            except OSError:
                raise ValueError("Nu pot citi token.txt. Verifică permisiunile.") from None
    return normalize_token(value)


def check_discord_installation() -> None:
    try:
        importlib.metadata.version("discord.py-self")
    except importlib.metadata.PackageNotFoundError:
        raise SystemExit('Lipsește discord.py-self. Într-un mediu virtual curat, rulează: python -m pip install -U "discord.py-self[voice]"') from None
    for package in ("discord.py", "py-cord", "discord"):
        try:
            importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            continue
        raise SystemExit('Există biblioteci Discord incompatibile în același mediu. Folosește un mediu virtual nou și instalează doar discord.py-self: python -m pip install -U "discord.py-self[voice]"')


def login_failure_message(index: int) -> str:
    return (f"[index {index}] Discord a refuzat autentificarea. Vezi status/code și faza în "
            "startup-diagnostics.log. Un refuz nu dovedește de ce tokenul a fost revocat. "
            "Nu se reîncearcă automat autentificarea refuzată. Nu trimite tokenul în chat.")


HELP_SECTIONS = (
    ("presence", (
        "stream <image|none> <text> <time>",
        "playing <image|none> <text> <time>",
        "listening <image|none> <text> <time>",
        "watching <image|none> <text> <time>",
        "twitch [image_url|none] <title> [| subtitle] [time]",
        "youtube [image_url|none] <title> [| subtitle] [time]",
        "spotify [image_url|none] <song> [| artist] [time]",
        "crunchyroll [image_url|none] <title> [| subtitle] [time]",
        "stopactivities",
        "game <image|none> <text> <time|off>",
        "activities",
        "stopstream / stopplaying / stoplistening / stopwatching",
        "stoptwitch / stopyoutube / stopspotify / stopcrunchyroll",
        "status <online|idle|dnd|invisible>",
    )),
    ("utility", (
        "avatar [user_id|@user] [hash]",
        "banner [user_id|@user] [hash]",
        "serverav [server_id]",
        "serverbanner [server_id]",
        "serverinfo [server_id]",
        "info [user_id|@user]",
        "ping",
        "uptime",
        "calc <expression>",
        "weather <city>",
        "pic <text> [color]",
        "tts [language] <text>",
        "showfile <name.txt>",
        "addnotepads (attach .txt up to 10 MB/.mp3) [name]",
        "files / arhiva",
        "namegenerator [1-20] / namegen [1-20]",
        "ascii <text>",
        "say [channel_id] <text>",
        "sreact <message_id> <emoji>",
        "copymsgid <channel_id> <message_id>",
        "afkcheck [on|off]",
        "massreport <channel_id> <user_id> <reason>",
    )),
    ("vc", (
        "join <channel_id> [file.mp3]  (server voice or group DM call)",
        "mp3 <file.mp3|url>  (voice or DM/group DM call)",
        "drag <@user|name|user_id> <target_voice_channel_id>",
        "leave",
        "stop",
        "def",
        "undef",
        "mute",
        "unmute",
        "volume <0-100>",
        "camera <on [image/video link]|image/video link|off>  (voice or DM/group DM call)",
        "screenshare <on [image/video link]|image/video link|off>  (voice or DM/group DM call)",
        "vcstate",
    )),
    ("fun", (
        "mock <on|off>",
        "reverse <on|off>",
        "modes",
        "choose <a> | <b>",
        "dice [1-100]",
        "coinflip",
        "8ball <question>",
    )),
    ("config", (
        "addtoken <token> [index 2-20]",
        "removetoken <index>",
        "tklist",
        "nsniper / stopsniper / sniperstatus",
        "snipe / clearsnipe",
        "help",
        "prefix <symbol>",
        "whitelist <user_id>  (remote control, no hosting needed)",
        "whitelist remove <user_id>",
        "whitelist list",
    )),
    ("magarii", (
        "startchannel <channel_id> [@user ...] <text|name.txt>",
        "stopchannel [channel_id|all]",
        "startrepeat <channel_id> [@user] <text|name.txt>",
        "stoprepeat [channel_id|all]",
        "beef <channel_id> <@user|name|user_id> <text|name.txt>",
        "stopbeef [channel_id|all]",
        "startspiced <channel_id> <@user|user_id> <text|name.txt>",
        "stopspiced [channel_id|all]",
        "delay <1-70>",
        "delaychannel <1-70>",
        "delayrepeat <1-70>",
        "delaybeef <1-70>",
        "delayspiced <1-70>",
        "loops",
        "stopallloops",
        "mock <channel_id> <@user|name|user_id>",
        "stopmock [channel_id] [user_id]",
        "copymsg <channel_id> <@user|name|user_id>",
        "stopcopy [channel_id] [user_id]",
        "clearall",
    )),
    ("reply", (
        "reply <channel_id> <@user|name|user_id> [text|name.txt]",
        "stopreply [channel_id] [user_id]",
    )),
    ("gc", (
        "gc",
        "antitrap <on|off>",
        "gcinfo <group_id>",
        "gc <id1> .. <id10> <group_name> <count 1-10>",
        "gcrename <group_id> <name>",
        "gcrename <group_id> <notepad.txt> [delay_seconds]",
        "gcrename stop [group_id]",
        "gcleave <group_id>",
    )),
)


def build_help(prefix: str = CURRENT_PREFIX, category: str | None = None) -> str:
    lines = ["s w a g", ""]
    categories = [f"-# help {section}" for section, _ in HELP_SECTIONS]
    if category is None:
        lines.extend(categories)
    else:
        category = category.strip().lower()
        commands = dict(HELP_SECTIONS).get(category)
        if commands is None:
            lines.append(f"-# unknown category: {category}")
            lines.extend(categories)
        else:
            lines.append(f"-# {category}")
            lines.extend(commands)
    lines.extend(("", "-# made by c2finesse & 81qv"))
    return "\n".join(lines)


def parse_command(content: str, prefix: str) -> tuple[str, list[str]] | None:
    if not content.startswith(prefix):
        return None
    raw = content[len(prefix):].strip()
    if not raw:
        return None
    try:
        parts = shlex.split(raw)
    except ValueError:
        parts = raw.split()
    if not parts:
        return None
    return parts[0].lower(), parts[1:]


def format_uptime(seconds: float) -> str:
    total = max(0, int(seconds))
    days, total = divmod(total, 86400)
    hours, total = divmod(total, 3600)
    minutes, secs = divmod(total, 60)
    return f"{days}d {hours}h {minutes}m {secs}s"


_BIN_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
}
_UNARY_OPS = {ast.UAdd: operator.pos, ast.USub: operator.neg}


def safe_calc(expression: str) -> int | float:
    if len(expression) > 160:
        raise ValueError("expression too long")

    def evaluate(node: ast.AST) -> int | float:
        if isinstance(node, ast.Expression):
            return evaluate(node.body)
        if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
            if not isinstance(node.value, bool) and math.isfinite(node.value):
                return node.value
        if isinstance(node, ast.BinOp) and type(node.op) in _BIN_OPS:
            left, right = evaluate(node.left), evaluate(node.right)
            if isinstance(node.op, ast.Pow) and (abs(left) > 1000 or abs(right) > 100):
                raise ValueError("power too large")
            result = _BIN_OPS[type(node.op)](left, right)
            if not math.isfinite(result) or abs(result) > 1e100:
                raise ValueError("result too large")
            return result
        if isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY_OPS:
            return _UNARY_OPS[type(node.op)](evaluate(node.operand))
        raise ValueError("invalid expression")

    return evaluate(ast.parse(expression, mode="eval"))


def mock_text(text: str) -> str:
    return "".join(char.upper() if index % 2 else char.lower() for index, char in enumerate(text))



_PROTECTED = re.compile(r"(<a?:\w+:\d+>|<[@#][!&]?\d+>|<t:\d+(?::\w)?>|https?://\S+)")


def transform_message(text: str, mock: bool, reverse: bool) -> str:
    parts = _PROTECTED.split(text)
    if mock:
        parts = [mock_text(part) if index % 2 == 0 else part for index, part in enumerate(parts)]
    if reverse:
        parts = [part[::-1] if index % 2 == 0 else part for index, part in enumerate(parts)][::-1]
    return "".join(parts)


class TextModes:

    def __init__(self):
        self.mock = False
        self.reverse = False

    @property
    def active(self) -> bool:
        return self.mock or self.reverse

    def toggle(self, mode: str, args: list[str]) -> bool:
        if len(args) > 1 or (args and args[0].lower() not in {"on", "off"}):
            raise ValueError(f"{mode} <on|off>")
        value = (args[0].lower() == "on") if args else not getattr(self, mode)
        setattr(self, mode, value)
        return value

    def describe(self) -> str:
        return f"mock: {'on' if self.mock else 'off'} | reverse: {'on' if self.reverse else 'off'}"


class ScriptMessages:

    def __init__(self, discord):
        self.nonces: set[str] = set()
        self.order = deque()
        original = discord.utils._generate_nonce

        def tracked_nonce() -> str:
            nonce = original()
            self.nonces.add(nonce)
            self.order.append(nonce)
            while len(self.order) > 500:
                self.nonces.discard(self.order.popleft())
            return nonce

        discord.utils._generate_nonce = tracked_nonce

    def sent_by_script(self, message) -> bool:
        return message.nonce is not None and str(message.nonce) in self.nonces


def resolve_local_file(name: str, allowed_dirs: tuple[Path, ...] = (DATA_DIR, ARHIVA_DIR, ROOT)) -> Path:
    if not name or len(name) > 160 or Path(name).is_absolute():
        raise ValueError("invalid file")
    for directory in allowed_dirs:
        candidate = (directory / name).resolve()
        try:
            candidate.relative_to(directory.resolve())
        except ValueError:
            continue
        if candidate.is_file():
            return candidate
    raise FileNotFoundError(name)


def parse_pic_args(args: list[str]) -> tuple[str, str]:
    from PIL import ImageColor
    words = list(args)
    color = "white"
    if len(words) > 1:
        candidate = words[-1]
        try:
            ImageColor.getrgb(candidate)
        except ValueError:
            if candidate.startswith("#"):
                raise ValueError("invalid color; use a name such as red or a hex color such as #ff0000")
        else:
            color = words.pop()
    text = " ".join(words).strip()
    if not text:
        raise ValueError("pic <text> [color]")
    return text, color


def make_pic(text: str, color: str = "white") -> io.BytesIO:
    from PIL import Image, ImageColor, ImageDraw, ImageFont

    text = text.strip()
    if not text:
        raise ValueError("missing text")
    if len(text) > 1200:
        raise ValueError("pic text too long (maximum 1200 characters)")
    try:
        fill = ImageColor.getrgb(color)
    except ValueError as error:
        raise ValueError("invalid color; use a color name or #RRGGBB") from error
    font_path = next((p for p in (
        os.environ.get("PIC_FONT"),
        str(ROOT / "font.ttf"),
        "/data/data/com.termux/files/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
        "/system/fonts/Roboto-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ) if p and Path(p).is_file()), None)
    if not font_path:
        raise RuntimeError("install a bold TTF font or set PIC_FONT")

    width, height, padding = 1000, 560, 60
    max_width, max_height = width - 2 * padding, height - 2 * padding
    background = "white" if max(fill[:3]) < 60 else "black"
    image = Image.new("RGB", (width, height), background)
    draw = ImageDraw.Draw(image)

    def wrap(font):
        lines = []
        for paragraph in text.split("\n"):
            line = ""
            for word in paragraph.split():
                while draw.textlength(word, font=font) > max_width:
                    low, high = 1, len(word)
                    while low < high:
                        middle = (low + high + 1) // 2
                        if draw.textlength(word[:middle], font=font) <= max_width:
                            low = middle
                        else:
                            high = middle - 1
                    if line:
                        lines.append(line)
                        line = ""
                    lines.append(word[:low])
                    word = word[low:]
                if not word:
                    continue
                candidate = (line + " " + word).strip()
                if line and draw.textlength(candidate, font=font) > max_width:
                    lines.append(line)
                    line = word
                else:
                    line = candidate
            lines.append(line)
        return lines

    for size in range(110, 5, -2):
        font = ImageFont.truetype(font_path, size)
        lines = wrap(font)
        line_height = math.ceil(size * 1.25)
        if len(lines) * line_height <= max_height:
            break
    else:
        raise ValueError("text cannot fit in the image; use less text")
    top = (height - len(lines) * line_height) / 2
    for index, line in enumerate(lines):
        draw.text((width / 2, top + (index + 0.5) * line_height), line,
                  font=font, fill=fill, anchor="mm")
    output = io.BytesIO()
    image.save(output, format="PNG")
    output.seek(0)
    return output


def parse_tts_args(args: list[str]) -> tuple[str, str]:
    words = list(args)
    language = os.environ.get("TTS_LANG", "ro").lower()
    if len(words) >= 2 and re.fullmatch(r"[a-z]{2}(?:-[a-z]{2})?", words[0].lower()):
        language = words.pop(0).lower()
    text = " ".join(words).strip()
    if not text:
        raise ValueError("tts [language] <text>")
    if len(text) > 200:
        raise ValueError("TTS text too long (maximum 200 characters)")
    if not re.fullmatch(r"[a-z]{2}(?:-[a-z]{2})?", language):
        raise ValueError("invalid TTS language; use ro, en, fr, etc.")
    return text, language


def make_tts_audio(text: str, language: str) -> io.BytesIO:
    if not text.strip() or len(text) > 200:
        raise ValueError("TTS requires 1-200 characters")
    query = urllib.parse.urlencode({
        "ie": "UTF-8", "q": text, "tl": language,
        "client": "tw-ob", "ttsspeed": "1",
    })
    request = urllib.request.Request(
        "https://translate.google.com/translate_tts?" + query,
        headers={"User-Agent": "Mozilla/5.0", "Accept": "audio/mpeg"},
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            content = response.read(2_000_001)
    except urllib.error.HTTPError as error:
        raise ValueError(f"Google TTS rejected the request (HTTP {error.code}); check the language or try again") from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise ValueError("Google TTS is unreachable; check your internet connection and try again") from None
    if len(content) > 2_000_000:
        raise ValueError("TTS audio is too large")
    if len(content) < 100 or not (content.startswith(b"ID3") or (content[0] == 0xff and content[1] & 0xe0 == 0xe0)):
        raise ValueError("Google TTS did not return valid MP3 audio; try again")
    return io.BytesIO(content)


async def send_tts_audio(target, args, discord, *, reply=False) -> None:
    text, language = parse_tts_args(args)
    audio = await asyncio.to_thread(make_tts_audio, text, language)
    file = discord.File(audio, filename="dorelugogonelu.mp3")
    try:
        if reply:
            await target.reply(file=file, allowed_mentions=discord.AllowedMentions.none(), mention_author=False)
        else:
            await target.send(file=file, allowed_mentions=discord.AllowedMentions.none())
    finally:
        file.close()


def run_media_process(arguments: list[str], timeout: int) -> None:
    try:
        completed = subprocess.run(
            arguments,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError:
        raise RuntimeError(f"missing executable: {arguments[0]}") from None
    except subprocess.TimeoutExpired:
        raise RuntimeError("media processing timed out") from None
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "media processing failed").strip()
        raise RuntimeError(detail[-400:])


def download_mp3(url: str, output_dir: Path) -> Path:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("mp3 requires a valid http/https URL without embedded credentials")

    output = output_dir / "fisier.mp3"
    converted = output_dir / "converted.mp3"
    yt_args = [
        "--extract-audio",
        "--audio-format", "mp3",
        "--audio-quality", "0",
        "--no-playlist",
        "--max-filesize", str(MP3_MAX_BYTES),
        "--no-warnings",
        "--ffmpeg-location", FFMPEG,
        "--output", str(output_dir / "converted.%(ext)s"),
        "--", url,
    ]
    commands: list[list[str]] = []
    yt_dlp = shutil.which("yt-dlp")
    if yt_dlp:
        commands.append([yt_dlp, *yt_args])
    if importlib.util.find_spec("yt_dlp") is not None:
        commands.append([sys.executable, "-m", "yt_dlp", *yt_args])

    errors: list[str] = []
    for command in commands:
        try:
            run_media_process(command, 240)
            if converted.is_file():
                converted.replace(output)
                break
        except (RuntimeError, OSError) as error:
            errors.append(str(error))

    if not output.is_file():
        raw = output_dir / "source.media"
        request = urllib.request.Request(
            url,
            headers={"User-Agent": "Mozilla/5.0", "Accept": "*/*", "Connection": "close"},
        )
        try:
            with urllib.request.urlopen(request, timeout=35) as response:
                content_type = response.headers.get("Content-Type", "").lower()
                length = response.headers.get("Content-Length")
                if length and int(length) > MP3_DOWNLOAD_MAX_BYTES:
                    raise ValueError("download is larger than 60 MB")
                if "text/html" in content_type:
                    raise ValueError("this page link requires yt-dlp; install it with: python -m pip install -U yt-dlp")
                with raw.open("wb") as handle:
                    total = 0
                    while True:
                        chunk = response.read(1024 * 1024)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > MP3_DOWNLOAD_MAX_BYTES:
                            raise ValueError("download is larger than 60 MB")
                        handle.write(chunk)
        except (urllib.error.URLError, TimeoutError, OSError) as error:
            detail = errors[-1][-160:] if errors else str(error)
            raise RuntimeError(f"MP3 download failed: {detail}") from None

        if raw.stat().st_size < 100:
            raise ValueError("the downloaded file is empty")
        with raw.open("rb") as handle:
            beginning = handle.read(512).lstrip().lower()
        if beginning.startswith((b"<!doctype html", b"<html")):
            raise ValueError("this page link requires yt-dlp; install it with: python -m pip install -U yt-dlp")
        try:
            run_media_process([
                FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
                "-i", str(raw), "-vn", "-map", "a:0",
                "-codec:a", "libmp3lame", "-b:a", "128k", str(output),
            ], 180)
        finally:
            raw.unlink(missing_ok=True)

    if not output.is_file() or output.stat().st_size < 1024:
        raise ValueError("the MP3 file could not be generated")
    if output.stat().st_size > MP3_MAX_BYTES:
        raise ValueError("the MP3 is larger than 24 MB")
    return output


async def send_mp3_link(message, url: str, discord) -> None:
    with tempfile.TemporaryDirectory(prefix="swag-mp3-") as temporary:
        source = await asyncio.to_thread(download_mp3, url, Path(temporary))
        await message.channel.send(
            file=discord.File(str(source), filename="fisier.mp3"),
            allowed_mentions=discord.AllowedMentions.none(),
        )


def fetch_weather(city: str) -> str:
    url = "https://wttr.in/" + urllib.parse.quote(city.strip()) + "?format=%l:+%C,+%t,+%w,+%h"
    request = urllib.request.Request(url, headers={"User-Agent": "swag-weather/1.0"})
    with urllib.request.urlopen(request, timeout=12) as response:
        return response.read(1000).decode("utf-8", "replace").strip()


def generate_names(args: list[str]) -> str:
    if len(args) > 1:
        raise ValueError("namegenerator [1-20]")
    count = int(args[0]) if args else 10
    if not 1 <= count <= 20:
        raise ValueError("namegenerator [1-20]")
    starts = ("Ael", "Bran", "Cael", "Dain", "Ely", "Fen", "Gar", "Hal", "Ily", "Jor", "Kael", "Lyr")
    ends = ("dor", "ion", "wyn", "riel", "thas", "mir", "lyn", "var", "ric", "nar")
    names = list(dict.fromkeys(a + b for a in starts for b in ends))
    return "\n".join(random.sample(names, count))


def discord_id(value: str, channel: bool = False) -> int:
    pattern = r"(?:<#)?([0-9]{15,25})>?" if channel else r"([0-9]{15,25})"
    match = re.fullmatch(pattern, value)
    if not match:
        raise ValueError("invalid channel/message ID")
    return int(match.group(1))


def user_id(value: str) -> int:
    match = re.fullmatch(r"(?:<@!?)?([0-9]{15,25})>?", value)
    if not match:
        raise ValueError("invalid user ID or mention")
    return int(match.group(1))


def resolve_user_id(value: str, client, guild=None) -> int:
    """Accepta <@id>, id numeric, @username sau nume - merge si daca te-au blocat
    (blocul nu ascunde userul din lista de membri/server cache)."""
    match = re.fullmatch(r"(?:<@!?)?([0-9]{15,25})>?", value)
    if match:
        return int(match.group(1))
    name = value.lstrip("@").casefold()
    candidates: dict[int, object] = {}
    if guild is not None:
        candidates.update({m.id: m for m in getattr(guild, "members", []) or []})
    candidates.update({u.id: u for u in getattr(client, "users", []) or []})
    matches = {
        uid: u for uid, u in candidates.items()
        if name in {
            str(u).casefold(),
            str(getattr(u, "name", "")).casefold(),
            str(getattr(u, "global_name", "")).casefold(),
            str(getattr(u, "display_name", "")).casefold(),
        }
    }
    if len(matches) != 1:
        raise ValueError(f"'{value}' not found or ambiguous; use the user ID")
    return next(iter(matches))


def delay_seconds(value: str, minimum: float = 1.0) -> float:
    seconds = float(value)
    if not math.isfinite(seconds) or not minimum <= seconds <= 70:
        raise ValueError(f"delay must be between {minimum:g} and 70 seconds")
    return seconds


def read_notepad(name: str) -> list[str]:
    path = resolve_local_file(name)
    if path.suffix.lower() != ".txt":
        raise ValueError("txt only")
    if path.stat().st_size > NOTEPAD_MAX_BYTES:
        raise ValueError("notepad too large (maximum 10 MB)")
    lines = [line.strip()[:1900] for line in path.read_text(encoding="utf-8-sig").splitlines()]
    lines = [line for line in lines if line]
    if not lines:
        raise ValueError("empty notepad")
    return lines


def extract_payload(args: list[str], default_name: str | None = None) -> tuple[str, list[str], str | None]:
    words = list(args)
    lines: list[str] = []
    pad_name = None
    for index, word in enumerate(words):
        if word.lower().endswith(".txt"):
            pad_name = word
            lines = read_notepad(word)
            words.pop(index)
            break
    if not lines and not " ".join(words).strip() and default_name:
        try:
            lines = read_notepad(default_name)
            pad_name = default_name
        except FileNotFoundError:
            pass
    text = " ".join(words).strip()
    if not text and not lines:
        raise ValueError("give text or a non-empty .txt notepad")
    if text and not lines:
        if len(text) > 1900:
            raise ValueError("text too long")
        lines = [text]
    return text, lines, pad_name


def list_local_files_pages() -> list[str]:
    groups = {".mp3": set(), ".txt": set()}
    for folder in (DATA_DIR, ARHIVA_DIR, ROOT):
        if not folder.is_dir():
            continue
        for file in folder.iterdir():
            extension = file.suffix.lower()
            if extension in groups and file.is_file():
                name = file.name.replace("\n", " ").replace("\r", " ")
                name = re.sub(r"([\\`*_~|])", r"\\\1", name)
                groups[extension].add(name)
    pages = []
    current = "FILES :\n"
    for index, (extension, names) in enumerate(groups.items()):
        heading = "\n" + extension.upper() + " :\n"
        if index:
            heading = "\n--------\n" + heading
        if len(current) + len(heading) > 1900:
            pages.append(current.rstrip())
            current = "FILES :\n"
        current += heading
        for name in sorted(names, key=str.casefold) or ["No files"]:
            line = "-# " + name + "\n"
            if len(current) + len(line) > 1900:
                pages.append(current.rstrip())
                current = "FILES :\n\n" + extension.upper() + " :\n"
            current += line
    pages.append(current.rstrip())
    return pages


async def run_extra_command(command, args, message, client, discord, voice=None) -> bool:
    if not client.user or message.author.id != client.user.id:
        return False
    if command in {"namegenerator", "namegen"}:
        await message.channel.send(generate_names(args))
    elif command == "ascii":
        text = " ".join(args).strip()
        if not text or len(text) > 100:
            raise ValueError("ascii <text up to 100 characters>")
        import pyfiglet
        art = pyfiglet.figlet_format(text, font="graffiti", width=80).rstrip()
        if len(art) > 1900 or "```" in art:
            raise ValueError("ascii output too long; use shorter text")
        await message.channel.send("```\n" + art + "\n```")
    elif command == "say":
        words = list(args)
        target = message.channel
        if words and re.fullmatch(r"(?:<#)?[0-9]{15,25}>?", words[0]):
            channel_id = discord_id(words.pop(0), channel=True)
            target = client.get_channel(channel_id) or await client.fetch_channel(channel_id)
        text = " ".join(words).strip()
        if not text or len(text) > 1900:
            raise ValueError("say [channel_id] <text up to 1900 characters>")
        await target.send(text, allowed_mentions=discord.AllowedMentions.none())
    elif command == "sreact":
        if len(args) != 2:
            raise ValueError("sreact <message_id> <emoji>")
        target = await message.channel.fetch_message(discord_id(args[0]))
        await target.add_reaction(args[1])
    elif command in {"files", "arhiva"}:
        for page in list_local_files_pages():
            await message.channel.send(page, allowed_mentions=discord.AllowedMentions.none())
    elif command == "stop":
        if not voice:
            raise ValueError("join voice first")
        play_silent_audio(voice, discord)
        pass  # No confirmation or diagnostic message in chat.
    elif command in {"addnotepads", "addnotepad"}:
        attachments = [
            attachment for attachment in message.attachments
            if Path(attachment.filename).suffix.lower() in {".txt", ".mp3"}
        ]
        if not attachments:
            raise ValueError("attach .txt or .mp3 files with addnotepads [name ...]")
        if len(attachments) > 10:
            raise ValueError("maximum 10 files per import")
        if args and len(args) != len(attachments):
            raise ValueError("use one name per attachment, or no names")

        saved: list[str] = []
        total_bytes = 0
        for index, attachment in enumerate(attachments):
            extension = Path(attachment.filename).suffix.lower()
            limit = NOTEPAD_MAX_BYTES if extension == ".txt" else MP3_MAX_BYTES
            declared_size = max(0, int(getattr(attachment, "size", 0) or 0))
            if declared_size > limit:
                maximum_mb = limit // (1024 * 1024)
                raise ValueError(f"{attachment.filename}: file too large (maximum {maximum_mb} MB)")
            raw = await attachment.read()
            if not raw:
                raise ValueError(f"{attachment.filename}: empty file")
            if len(raw) > limit:
                maximum_mb = limit // (1024 * 1024)
                raise ValueError(f"{attachment.filename}: file too large (maximum {maximum_mb} MB)")
            total_bytes += len(raw)
            if total_bytes > IMPORT_TOTAL_MAX_BYTES:
                raise ValueError("total import size cannot exceed 100 MB")

            requested_name = args[index] if args else attachment.filename
            name = re.sub(r"[^\w.\- ]", "_", Path(requested_name).name).strip()
            if not name:
                name = f"import_{index + 1}{extension}"
            elif not name.lower().endswith(extension):
                if Path(name).suffix.lower() in {".txt", ".mp3"}:
                    name = str(Path(name).with_suffix(extension))
                else:
                    name += extension

            destination = DATA_DIR / name
            if extension == ".txt":
                text = raw.decode("utf-8-sig", "replace")
                line_count = sum(1 for line in text.splitlines() if line.strip())
                if not line_count:
                    raise ValueError(f"{name}: empty notepad")
                destination.write_text(text, encoding="utf-8")
                saved.append(f"{name} ({line_count} lines)")
            else:
                destination.write_bytes(raw)
                saved.append(name)

        pass  # No confirmation or diagnostic message in chat.
    else:
        return False
    return True


def help_pages(prefix: str, category: str | None = None) -> list[str]:
    pages: list[str] = []
    current = ""
    for line in build_help(prefix, category).splitlines():
        if len(current) + len(line) + 1 > 1900:
            pages.append(current.rstrip())
            current = ""
        current += line + "\n"
    if current.strip():
        pages.append(current.rstrip())
    return pages


def log_command_failure(command: str, error: Exception) -> None:
    diagnostic("command_failure", error=error)


async def send_help(message, discord, category: str | None = None) -> None:
    for page in help_pages(CURRENT_PREFIX, category):
        try:
            await message.channel.send(page, allowed_mentions=discord.AllowedMentions.none())
        except discord.HTTPException as error:
            # Some Discord deployments reject formatted command output with a
            # generic 400. Retry once without subtext Markdown; preserve all
            # other failures so their real status remains visible in console.
            if getattr(error, "status", None) != 400:
                raise
            plain_page = re.sub(r"(?m)^-# ?", "", page)
            if plain_page == page:
                raise
            log_command_failure("help formatted", error)
            await message.channel.send(
                plain_page, allowed_mentions=discord.AllowedMentions.none()
            )


async def run_manual_command(command, args, message, client, discord) -> bool:
    if not client.user or message.author.id != client.user.id:
        return False
    if command == "react":
        if len(args) != 3:
            raise ValueError("react <channel_id> <message_id> <emoji>")
        channel_id = discord_id(args[0], channel=True)
        message_id = discord_id(args[1])
        emoji = args[2].strip()
        if not emoji or len(emoji) > 100 or any(char.isspace() for char in emoji):
            raise ValueError("use one standard or custom emoji")
        channel = client.get_channel(channel_id) or await client.fetch_channel(channel_id)
        target = await channel.fetch_message(message_id)
        
        await target.add_reaction(emoji)
        return True
    if command == "copymsgid":
        if len(args) != 2:
            raise ValueError("copymsgid <channel_id> <message_id>")
        channel_id = discord_id(args[0], channel=True)
        message_id = discord_id(args[1])
        channel = client.get_channel(channel_id) or await client.fetch_channel(channel_id)
        target = await channel.fetch_message(message_id)
        if not target.content:
            raise ValueError("copymsgid requires one text message")
        await message.channel.send(
            target.content[:1900],
            allowed_mentions=discord.AllowedMentions.none(),
        )
        return True
    if command == "gc":
        if args:
            raise ValueError("gc lists existing groups; gcinfo/gcrename/gcleave <group_id>")
        groups = [channel for channel in client.private_channels
                  if isinstance(channel, discord.GroupChannel)]
        text = "\n".join(f"{channel.name or 'group'} | {channel.id}" for channel in groups)
        await message.channel.send(text[:1900] or "no groups", allowed_mentions=discord.AllowedMentions.none())
        return True
    if command in {"gcinfo", "gcrename", "gcleave"}:
        if not args:
            raise ValueError(f"{command} <group_id>")
        channel_id = discord_id(args[0], channel=True)
        group = client.get_channel(channel_id) or await client.fetch_channel(channel_id)
        if not isinstance(group, discord.GroupChannel):
            raise ValueError("not a group DM")
        if command == "gcinfo":
            if len(args) != 1:
                raise ValueError("gcinfo <group_id>")
            await message.channel.send(
                f"{group.name or 'group'}\nid: {group.id}\nmembers: {len(group.recipients) + 1}",
                allowed_mentions=discord.AllowedMentions.none())
        elif command == "gcrename":
            name = " ".join(args[1:]).strip()
            if not name or len(name) > 100:
                raise ValueError("group name must contain 1-100 characters")
            await group.edit(name=name)
        else:
            if len(args) != 1:
                raise ValueError("gcleave <one group_id>")
            await group.leave()
        return True
    return False


def presence_seconds(value: str) -> float:
    match = re.fullmatch(r"(\d+(?:\.\d+)?)([smhdz]?)", value.lower())
    if not match:
        raise ValueError("time: 40, 40m, 200h, 2z; use 0 to start now")
    amount = float(match.group(1))
    result = amount * {"": 60, "s": 1, "m": 60, "h": 3600, "d": 86400, "z": 86400}[match.group(2)]
    if not math.isfinite(result):
        raise ValueError("invalid time")
    return result


def presence_spec(args: list[str], now: float) -> dict:
    if len(args) < 3:
        raise ValueError("<image_url|none> <text> <time>; example: none movie 200h")
    image = args[0]
    if image.lower() in {"none", "off", "-"}:
        image = ""
    elif urllib.parse.urlparse(image).scheme not in {"https", "http"} or not urllib.parse.urlparse(image).hostname:
        raise ValueError("image must be an http/https URL or none")
    text = " ".join(args[1:-1]).strip()
    if not text or len(text) > 128:
        raise ValueError("text must contain 1-128 characters")
    start = now - presence_seconds(args[-1])
    if start < 0:
        raise ValueError("time offset would be before 1970")
    return {"image": image, "text": text, "start": int(start * 1000)}


def platform_presence_spec(args: list[str], now: float) -> dict:
    if not args:
        raise ValueError("[image_url|none] <title> [| subtitle] [time]; example: https://example.com/photo.png Live | ranked 200h")
    words = " ".join(args).strip().split()
    image = None  # None keeps the platform logo; empty string disables the image.
    if words and words[0].lower() in {"none", "off", "-"}:
        image = ""
        words = words[1:]
    elif words and words[0].lower().startswith(("http:", "https:")):
        candidate = words.pop(0)
        parsed = urllib.parse.urlparse(candidate)
        if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError("image must be a public http/https image URL")
        image = candidate
    start = now
    if len(words) > 1:
        try:
            elapsed = presence_seconds(words[-1])
        except ValueError:
            pass
        else:
            start -= elapsed
            words = words[:-1]
    if start < 0:
        raise ValueError("time offset would be before 1970")
    details, _, state = " ".join(words).partition("|")
    details = details.strip()
    state = state.strip()
    if not details or len(details) > 128:
        raise ValueError("title must contain 1-128 characters")
    if len(state) > 128:
        raise ValueError("subtitle must contain at most 128 characters")
    return {"details": details, "state": state, "start": int(start * 1000), "image": image}


class PresenceManager:
    def __init__(self, client, discord):
        self.client = client
        self.discord = discord
        self.activities: dict[str, object] = {}
        self.lock = asyncio.Lock()

    async def external_assets(self, image: str, label: str):
        proxied = await self.client.proxy_external_application_assets(PRESENCE_APP_ID, image)
        if not proxied:
            raise ValueError("Discord could not load this image")
        return self.discord.ActivityAssets(large_image=proxied[0], large_text=label)

    def activity_type(self, kind: str):
        return {
            "stream": self.discord.ActivityType.streaming,
            "playing": self.discord.ActivityType.playing,
            "listening": self.discord.ActivityType.listening,
            "watching": self.discord.ActivityType.watching,
        }[kind]

    async def save(self, key: str, activity) -> None:
        async with self.lock:
            updated = {**self.activities, key: activity}
            await self.client.change_presence(activities=list(updated.values()))
            self.activities = updated

    async def start(self, kind: str, args: list[str]) -> None:
        spec = presence_spec(args, time.time())
        assets = await self.external_assets(spec["image"], spec["text"]) if spec["image"] else None
        options = {
            "type": self.activity_type(kind), "name": spec["text"], "details": spec["text"],
            "application_id": PRESENCE_APP_ID, "assets": assets,
            "timestamps": {"start": spec["start"]},
        }
        if kind == "stream":
            options["url"] = os.environ.get("STREAM_URL", "https://www.twitch.tv/discord")
        await self.save(kind, self.discord.Activity(**options))

    async def start_platform(self, platform: str, args: list[str]) -> dict:
        config = PLATFORM_PRESENCES[platform]
        spec = platform_presence_spec(args, time.time())
        image = config["image"] if spec["image"] is None else spec["image"]
        assets = await self.external_assets(image, config["name"]) if image else None
        options = {
            "type": self.activity_type(config["kind"]),
            "name": config["name"],
            "details": spec["details"],
            "state": spec["state"] or None,
            "application_id": PRESENCE_APP_ID,
            "assets": assets,
            "timestamps": {"start": spec["start"]},
        }
        if platform == "twitch":
            options["url"] = os.environ.get(
                "TWITCH_URL", os.environ.get("STREAM_URL", "https://www.twitch.tv/")
            )
        await self.save(platform, self.discord.Activity(**options))
        return spec

    async def stop(self, kind: str | None = None) -> None:
        async with self.lock:
            updated = {key: value for key, value in self.activities.items() if kind is not None and key != kind}
            await self.client.change_presence(activities=list(updated.values()))
            self.activities = updated

    async def command(self, command, args, message) -> bool:
        if command in PLATFORM_PRESENCES:
            spec = await self.start_platform(command, args)
            name = PLATFORM_PRESENCES[command]["name"]
            pass  # No confirmation or diagnostic message in chat.
            return True
        if command.startswith("stop") and command[4:] in PLATFORM_PRESENCES:
            platform = command[4:]
            await self.stop(platform)
            pass  # No confirmation or diagnostic message in chat.
            return True
        if command == "game":
            if len(args) == 1 and args[0].lower() in {"off", "stop"}:
                await self.stop("playing")
                return True
            command = "playing"
        if command in {"stream", "playing", "listening", "watching"}:
            await self.start(command, args)
            return True
        if command in {"gameoff", "stopactivities", "stopstream", "stopplaying", "stoplistening", "stopwatching"}:
            kind = None if command == "stopactivities" else "playing" if command == "gameoff" else command[4:]
            await self.stop(kind)
            return True
        if command == "activities":
            text = "\n".join(f"{kind}: {activity.name}" for kind, activity in self.activities.items())
            await message.channel.send(text or "no activities")
            return True
        return False


class AntiTrap:
    def __init__(self):
        self.enabled = False
        self.pending: set[int] = set()

    async def handle(self, channel, client, discord):
        if (not self.enabled or not client.user
                or not isinstance(channel, discord.GroupChannel)
                or channel.owner_id == client.user.id or channel.id in self.pending):
            return
        self.pending.add(channel.id)
        try:
            await channel.leave(silent=True)
        except Exception:
            print(f"antitrap: could not leave group {channel.id}; check permissions")
        finally:
            self.pending.discard(channel.id)

    async def command(self, args, message, client, discord):
        if not client.user or message.author.id != client.user.id:
            return False
        if len(args) != 1 or args[0].lower() not in {"on", "off"}:
            raise ValueError("antitrap <on|off>")
        self.enabled = args[0].lower() == "on"
        pass  # No confirmation or diagnostic message in chat.
        return True


class GroupTools:

    def __init__(self, client, discord):
        self.client = client
        self.discord = discord
        self.rename_tasks: dict[int, asyncio.Task] = {}

    async def api(self, method: str, path: str, payload=None, **params):
        route = self.discord.http.Route(method, path, **params)
        return await self.client.http.request(route, json=payload)

    async def say(self, message, text: str) -> None:
        await message.channel.send(f"-# {text}"[:1900], allowed_mentions=self.discord.AllowedMentions.none())

    async def create_groups(self, args: list[str], message) -> None:
        ids: list[int] = []
        rest: list[str] = []
        for word in args:
            if re.fullmatch(r"(?:<@!?)?[0-9]{15,25}>?", word) and not rest:
                ids.append(user_id(word))
            else:
                rest.append(word)
        count = 1
        if rest and re.fullmatch(r"[0-9]{1,2}", rest[-1]):
            count = int(rest.pop())
        name = " ".join(rest).strip() or "Group"
        if not ids:
            raise ValueError("gc <id1> .. <id10> <group_name> <count 1-10>")
        if len(ids) > 10:
            raise ValueError("maximum 10 ids")
        if not 1 <= count <= 10:
            raise ValueError("group count must be 1-10")
        created = 0
        failed = 0
        for number in range(1, count + 1):
            group_name = (f"{name} {number}" if count > 1 else name)[:100]
            try:
                data = await self.api("POST", "/users/@me/channels", {"recipients": [str(i) for i in ids]})
                await self.api("PATCH", "/channels/{channel_id}", {"name": group_name}, channel_id=int(data["id"]))
                created += 1
            except Exception as error:
                failed += 1
                print(f"[gc] create failed: {error}")
            await asyncio.sleep(2.5)
        await self.say(message, f"gc: {created}/{count} groups created" + (f" ({failed} failed)" if failed else ""))

    async def rename_loop(self, group_id: int, names: list[str], delay: float) -> None:
        index = 0
        try:
            while True:
                name = names[index % len(names)][:100]
                index += 1
                try:
                    await self.api("PATCH", "/channels/{channel_id}", {"name": name}, channel_id=group_id)
                except self.discord.HTTPException as error:
                    print(f"[gcrename] {group_id}: {error}")
                    if error.status in {403, 404}:
                        break
                except Exception as error:
                    print(f"[gcrename] {group_id}: {error}")
                await asyncio.sleep(delay)
        except asyncio.CancelledError:
            raise
        finally:
            if self.rename_tasks.get(group_id) is asyncio.current_task():
                self.rename_tasks.pop(group_id, None)

    async def stop_rename(self, group_id: int | None = None) -> int:
        ids = list(self.rename_tasks) if group_id is None else [group_id]
        stopped = 0
        for key in ids:
            task = self.rename_tasks.pop(key, None)
            if task:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
                stopped += 1
        return stopped

    async def command(self, command: str, args: list[str], message) -> bool:
        if command == "gc" and args:
            await self.create_groups(args, message)
            return True
        if command == "gcrename":
            if args and args[0].lower() in {"stop", "off"}:
                target = discord_id(args[1], channel=True) if len(args) > 1 else None
                stopped = await self.stop_rename(target)
                await self.say(message, f"gcrename auto stopped: {stopped}")
                return True
            if len(args) >= 2 and args[1].lower().endswith(".txt"):
                if len(args) > 3:
                    raise ValueError("gcrename <group_id> <notepad.txt> [delay_seconds]")
                group_id = discord_id(args[0], channel=True)
                group = self.client.get_channel(group_id) or await self.client.fetch_channel(group_id)
                if not isinstance(group, self.discord.GroupChannel):
                    raise ValueError("not a group DM")
                names = read_notepad(args[1])
                delay = float(args[2]) if len(args) == 3 else 10.0
                if not math.isfinite(delay) or not 5 <= delay <= 3600:
                    raise ValueError("delay must be between 5 and 3600 seconds")
                await self.stop_rename(group_id)
                self.rename_tasks[group_id] = asyncio.create_task(self.rename_loop(group_id, names, delay))
                await self.say(message, f"gcrename auto: {len(names)} names | every {delay:g}s | stop: gcrename stop {group_id}")
                return True
            return False
        return False



VIDEO_STREAMER_JS = r'''
import { Client } from "discord.js-selfbot-v13";
import { Streamer, playStream } from "@dank074/discord-video-stream";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import axios from "axios";

const [token, guildId, channelId, mediaUrl, mode, runId] = process.argv.slice(2);
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const W = Number(process.env.STREAM_WIDTH || 1280);
const H = Number(process.env.STREAM_HEIGHT || 720);
const FPS = Number(process.env.STREAM_FPS || 30);
const KIND = mode === "camera" ? "camera" : "go-live";

async function fetchMedia(url) {
  const r = await axios.get(url, {
    responseType: "arraybuffer",
    timeout: 30000,
    maxContentLength: 200 * 1024 * 1024,
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  const ct = String(r.headers["content-type"] || "").toLowerCase();
  const isVideo = ct.startsWith("video/") || /\.(mp4|webm|mov|mkv|gif)(\?|$)/i.test(url);
  const ext = isVideo ? (ct.includes("gif") || /\.gif/i.test(url) ? ".gif" : ".mp4") : ".img";
  const file = path.join(os.tmpdir(), "pyshare_" + Date.now() + ext);
  fs.writeFileSync(file, Buffer.from(r.data));
  return { file, isVideo };
}

function buildArgs(media) {
  let input;
  if (!media) input = ["-re", "-f", "lavfi", "-i", "color=c=black:s=" + W + "x" + H + ":r=" + FPS];
  else if (media.isVideo) input = ["-re", "-stream_loop", "-1", "-i", media.file];
  else input = ["-re", "-loop", "1", "-framerate", String(FPS), "-i", media.file];
  return [
    "-hide_banner", "-loglevel", "error",
    ...input,
    "-map", "0:v:0", "-an",
    "-vf", "scale=" + W + ":" + H + ":force_original_aspect_ratio=decrease,pad=" + W + ":" + H + ":(ow-iw)/2:(oh-ih)/2,fps=" + FPS + ",format=yuv420p",
    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
    "-profile:v", "baseline", "-level", "3.1", "-g", String(FPS), "-keyint_min", String(FPS),
    "-bf", "0", "-x264-params", "repeat-headers=1",
    "-b:v", "2500k", "-maxrate", "2500k", "-bufsize", "5000k",
    "-f", "nut", "pipe:1",
  ];
}

function cleanup(streamer, client, media, ff) {
  try { streamer?.stopStream?.(); } catch {}
  try { streamer?.signalVideo?.(false); } catch {}
  try { streamer?.leaveVoice?.(); } catch {}
  try { client?.destroy?.(); } catch {}
  try { ff?.kill("SIGKILL"); } catch {}
  try { if (media?.file) fs.unlinkSync(media.file); } catch {}
}

let client = null;
let streamer = null;
let media = null;
let ff = null;
const controller = new AbortController();
const boot = (msg) => console.log("[boot] " + msg + (runId ? " " + runId : ""));
try {
  if (mediaUrl && mediaUrl !== "-") media = await fetchMedia(mediaUrl);
  client = new Client({ checkUpdate: false });
  client.on("error", () => {});
  streamer = new Streamer(client, { forceChacha20Encryption: true });
  await client.login(token);
  if (!client.readyAt) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("client ready timeout")), 30000);
      client.once("ready", () => { clearTimeout(timer); resolve(); });
    });
  }
  boot("login ok");
  await streamer.joinVoice(guildId, channelId);
  boot("joined voice");
  ff = spawn(FFMPEG, buildArgs(media), { stdio: ["ignore", "pipe", "pipe"] });
  ff.stderr.on("data", (d) => {
    const m = String(d).trim();
    if (m) console.error("[ffmpeg]", m.slice(0, 200));
  });
  ff.once("error", (e) => {
    console.error("[ffmpeg spawn]", String((e && (e.code || e.message)) || e));
    try { ff.stdout.destroy(e); } catch {}
  });
  const shutdown = () => {
    try { controller.abort(); } catch {}
    cleanup(streamer, client, media, ff);
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  boot("streaming started");
  await playStream(ff.stdout, streamer, { type: KIND, width: W, height: H, frameRate: FPS }, controller.signal);
  boot("stream ended");
} catch (e) {
  if (!controller.signal.aborted) {
    console.error("[videostream]", String((e && (e.stack || e.code)) || e).slice(0, 300));
    process.exitCode = 1;
  }
} finally {
  cleanup(streamer, client, media, ff);
}
'''.strip() + "\n"



# DM / Group DM call streamer — finesse14-discord-video-stream (Node 22.4+).
# Screen share and camera inside DM / group DM calls; uses "@lng2004/discord.js-selfbot-v13".
DM_STREAMER_JS = r'''
import { Client } from "@lng2004/discord.js-selfbot-v13";
import { DMStreamer } from "finesse14-discord-video-stream";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import axios from "axios";

const [token, channelId, mediaUrl, mode, runId] = process.argv.slice(2);
const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
const W = Number(process.env.STREAM_WIDTH || 1280);
const H = Number(process.env.STREAM_HEIGHT || 720);
const FPS = Number(process.env.STREAM_FPS || 30);
const TARGET = mode === "camera" ? "camera" : "screen";

const boot = (msg) => console.log("[boot] " + msg + (runId ? " " + runId : ""));

async function fetchMedia(url) {
  const r = await axios.get(url, {
    responseType: "arraybuffer",
    timeout: 30000,
    maxContentLength: 200 * 1024 * 1024,
    headers: { "User-Agent": "Mozilla/5.0" },
  });
  const ct = String(r.headers["content-type"] || "").toLowerCase();
  const isVideo = ct.startsWith("video/") || /\.(mp4|webm|mov|mkv)(\?|$)/i.test(url);
  const ext = isVideo ? ".mp4" : (/\.gif/i.test(url) || ct.includes("gif") ? ".gif" : ".img");
  const file = path.join(os.tmpdir(), "dmstream_" + Date.now() + ext);
  fs.writeFileSync(file, Buffer.from(r.data));
  return { file, isVideo };
}

function makeBlackImage() {
  const file = path.join(os.tmpdir(), "dmstream_black_" + Date.now() + ".png");
  return new Promise((resolve, reject) => {
    const ff = spawn(FFMPEG, [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=black:s=" + W + "x" + H + ":r=" + FPS,
      "-frames:v", "1", file,
    ], { stdio: "ignore" });
    ff.on("error", reject);
    ff.on("close", (code) => code === 0 ? resolve(file) : reject(new Error("ffmpeg black frame failed (" + code + ")")));
  });
}

let client = null;
let streamer = null;
let mediaFile = null;
const controller = new AbortController();

function cleanup() {
  try { controller.abort(); } catch {}
  try { streamer?.stopStream?.(); } catch {}
  try { streamer?.leaveCall?.(); } catch {}
  try { streamer?.destroy?.(); } catch {}
  try { client?.destroy?.(); } catch {}
  try { if (mediaFile) fs.unlinkSync(mediaFile); } catch {}
}

try {
  client = new Client({ checkUpdate: false });
  client.on("error", () => {});
  await client.login(token);
  if (!client.readyAt) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("client ready timeout")), 30000);
      client.once("ready", () => { clearTimeout(timer); resolve(); });
    });
  }
  boot("login ok");
  streamer = new DMStreamer(client, { timeoutMs: 20000 });
  streamer.on("callReady", () => boot("call ready"));
  streamer.on("streamReady", () => boot("stream ready"));
  streamer.on("playbackStart", () => boot("streaming started"));
  streamer.on("playbackEnd", () => boot("playback ended"));

  let input = null;
  let isImage = false;
  if (mediaUrl && mediaUrl !== "-") {
    const media = await fetchMedia(mediaUrl);
    mediaFile = media.file;
    input = media.file;
    isImage = !media.isVideo;
  } else {
    mediaFile = await makeBlackImage();
    input = mediaFile;
    isImage = true;
  }

  await streamer.joinCall(channelId, { signal: controller.signal });
  boot("joined call");
  if (TARGET === "screen") {
    await streamer.createStream({ signal: controller.signal });
    boot("stream created");
  }
  await streamer.play(input, {
    target: TARGET,
    width: W,
    height: H,
    fps: FPS,
    includeAudio: false,
    isImage,
    signal: controller.signal,
  });
  boot("playback finished");
} catch (e) {
  if (!controller.signal.aborted) {
    console.error("[dmstream]", String((e && (e.stack || e.code)) || e).slice(0, 300));
    process.exitCode = 1;
  }
} finally {
  cleanup();
}
'''.strip() + "\n"


class VideoStreamer:

    def __init__(self):
        self.processes: dict[str, subprocess.Popen] = {}

    def is_active(self, key: str) -> bool:
        proc = self.processes.get(key)
        return proc is not None and proc.poll() is None

    def stop(self, key: str) -> bool:
        proc = self.processes.pop(key, None)
        if not proc:
            return False
        with contextlib.suppress(Exception):
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        try:
            proc.wait(timeout=6)
        except Exception:
            with contextlib.suppress(Exception):
                os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        return True

    def stop_all(self, prefix: str | None = None) -> int:
        keys = [k for k in self.processes if prefix is None or k.startswith(prefix)]
        return sum(1 for key in keys if self.stop(key))

    async def _watch(self, key: str, proc: subprocess.Popen) -> None:
        code = await asyncio.to_thread(proc.wait)
        if self.processes.get(key) is proc:
            self.processes.pop(key, None)
            print(f"[videostream] {key} exited with code {code}; see videostream.log")

    @staticmethod
    def find_executable(names: tuple[str, ...], extra_paths: tuple[str, ...] = ()) -> str | None:
        for name in names:
            found = shutil.which(name)
            if found:
                return found
        for candidate in extra_paths:
            path = Path(candidate)
            if path.is_file() and os.access(path, os.X_OK):
                return str(path)
        return None

    async def _ensure_video_packages(self) -> None:
        if ((ROOT / "node_modules" / "@dank074" / "discord-video-stream").is_dir()
                and (ROOT / "node_modules" / "discord.js-selfbot-v13").is_dir()
                and (ROOT / "node_modules" / "axios").is_dir()):
            return
        npm = self.find_executable(("npm", "npm.cmd"),
                                   ("/data/data/com.termux/files/usr/bin/npm",))
        if not npm:
            raise RuntimeError(
                "video packages missing and npm not found. Install Node.js, then run once in the script folder: "
                "npm install @dank074/discord-video-stream discord.js-selfbot-v13 axios")
        try:
            result = await asyncio.to_thread(
                subprocess.run,
                [npm, "install", "--no-audit", "--no-fund",
                 "@dank074/discord-video-stream", "discord.js-selfbot-v13", "axios"],
                cwd=str(ROOT), capture_output=True, text=True, timeout=900)
        except subprocess.TimeoutExpired:
            raise RuntimeError(
                "npm install timed out; run manually in the script folder: "
                "npm install @dank074/discord-video-stream discord.js-selfbot-v13 axios")
        output = ((result.stderr or "") + (result.stdout or ""))[-400:]
        if result.returncode != 0 or not (ROOT / "node_modules" / "@dank074" / "discord-video-stream").is_dir():
            raise RuntimeError(f"npm install failed (code {result.returncode}): "
                               f"{output.strip()[-300:] or 'no output'}")

    async def _ensure_dm_video_packages(self) -> None:
        """One-time npm install for DM/group DM calls (finesse14 fork); raises with npm output on failure."""
        if ((ROOT / "node_modules" / "finesse14-discord-video-stream").is_dir()
                and (ROOT / "node_modules" / "@lng2004" / "discord.js-selfbot-v13").is_dir()
                and (ROOT / "node_modules" / "axios").is_dir()):
            return
        npm = self.find_executable(("npm", "npm.cmd"),
                                   ("/data/data/com.termux/files/usr/bin/npm",))
        if not npm:
            raise RuntimeError(
                "DM/group stream packages missing and npm not found. Install Node.js 22.4+, then run once in the script folder: "
                "npm install finesse14-discord-video-stream @lng2004/discord.js-selfbot-v13 axios")
        try:
            result = await asyncio.to_thread(
                subprocess.run,
                [npm, "install", "--no-audit", "--no-fund",
                 "finesse14-discord-video-stream", "@lng2004/discord.js-selfbot-v13", "axios"],
                cwd=str(ROOT), capture_output=True, text=True, timeout=1200)
        except subprocess.TimeoutExpired:
            raise RuntimeError(
                "npm install timed out; run manually in the script folder: "
                "npm install finesse14-discord-video-stream @lng2004/discord.js-selfbot-v13 axios")
        output = ((result.stderr or "") + (result.stdout or ""))[-400:]
        if result.returncode != 0 or not (ROOT / "node_modules" / "finesse14-discord-video-stream").is_dir():
            raise RuntimeError(f"npm install failed (code {result.returncode}): "
                               f"{output.strip()[-300:] or 'no output'}")

    async def start_dm(self, key: str, token: str, channel_id: int,
                       link: str, ffmpeg: str = "ffmpeg") -> str:
        """Camera/screen share inside a DM or group DM call."""
        self.stop(key)
        node = self.find_executable(
            ("node", "node.exe"),
            ("/data/data/com.termux/files/usr/bin/node", "/usr/local/bin/node", "/usr/bin/node"))
        if not node:
            raise RuntimeError(
                "DM/group camera/screenshare needs Node.js 22.4+ - https://nodejs.org - then run once in the script folder: "
                "npm install finesse14-discord-video-stream @lng2004/discord.js-selfbot-v13 axios")
        if shutil.which(ffmpeg) is None and not Path(ffmpeg).is_file():
            raise RuntimeError(f"ffmpeg not found ({ffmpeg}); Termux: pkg install ffmpeg")
        await self._ensure_dm_video_packages()
        helper = ROOT / "dmstream.mjs"
        helper.write_text(DM_STREAMER_JS, encoding="utf-8")
        env = os.environ.copy()
        if ffmpeg and ffmpeg != "ffmpeg":
            env["FFMPEG_PATH"] = ffmpeg
        log_path = ROOT / "dmstream.log"
        run_id = f"{int(time.time())}-{random.randint(1000, 9999)}"
        kind = key.split(":", 1)[1]
        with open(log_path, "ab", buffering=0) as log:
            proc = subprocess.Popen(
                [node, str(helper), token, str(channel_id), link or "-", kind, run_id],
                cwd=str(ROOT), env=env, stdout=log, stderr=subprocess.STDOUT,
                start_new_session=True)
        # Wait for the helper to confirm playback actually started.
        marker = f"[boot] streaming started {run_id}"
        started = False
        deadline = time.monotonic() + 75
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                tail = log_path.read_bytes()[-600:].decode("utf-8", "replace").strip()
                raise RuntimeError(
                    f"DM streamer exited instantly (code {proc.returncode}): "
                    f"{tail[-300:] or 'no output - check node 22.4+, ffmpeg and the npm packages'}")
            try:
                if marker in log_path.read_bytes()[-8000:].decode("utf-8", "replace"):
                    started = True
                    break
            except OSError:
                pass
            await asyncio.sleep(1)
        self.processes[key] = proc
        asyncio.create_task(self._watch(key, proc))
        if started:
            return ("image loop" if link else "black screen loop") + " until off/leave"
        return "still starting after 75s; if it never shows up check dmstream.log"

    async def start(self, key: str, token: str, guild_id: int, channel_id: int,
                    link: str, ffmpeg: str = "ffmpeg") -> str:
        self.stop(key)
        node = self.find_executable(
            ("node", "node.exe"),
            ("/data/data/com.termux/files/usr/bin/node", "/usr/local/bin/node", "/usr/bin/node"))
        if not node:
            raise RuntimeError(
                "screenshare/camera needs Node.js - Termux: pkg install nodejs | "
                "others: https://nodejs.org - then run once in the script folder: "
                "npm install @dank074/discord-video-stream discord.js-selfbot-v13 axios")
        if shutil.which(ffmpeg) is None and not Path(ffmpeg).is_file():
            raise RuntimeError(f"ffmpeg not found ({ffmpeg}); Termux: pkg install ffmpeg")
        await self._ensure_video_packages()
        helper = ROOT / "videostream.mjs"
        helper.write_text(VIDEO_STREAMER_JS, encoding="utf-8")
        env = os.environ.copy()
        if ffmpeg and ffmpeg != "ffmpeg":
            env["FFMPEG_PATH"] = ffmpeg
        log_path = ROOT / "videostream.log"
        run_id = f"{int(time.time())}-{random.randint(1000, 9999)}"
        kind = key.split(":", 1)[1]
        with open(log_path, "ab", buffering=0) as log:
            proc = subprocess.Popen(
                [node, str(helper), token, str(guild_id), str(channel_id), link or "-", kind, run_id],
                cwd=str(ROOT), env=env, stdout=log, stderr=subprocess.STDOUT,
                start_new_session=True)
        
        marker = f"[boot] streaming started {run_id}"
        started = False
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                tail = log_path.read_bytes()[-600:].decode("utf-8", "replace").strip()
                raise RuntimeError(
                    f"streamer exited instantly (code {proc.returncode}): "
                    f"{tail[-300:] or 'no output - check node and the npm packages'}")
            try:
                if marker in log_path.read_bytes()[-8000:].decode("utf-8", "replace"):
                    started = True
                    break
            except OSError:
                pass
            await asyncio.sleep(1)
        self.processes[key] = proc
        asyncio.create_task(self._watch(key, proc))
        if started:
            return ("image loop" if link else "black screen loop") + " until off/leave"
        return "still starting after 45s; if it never shows up check videostream.log"


async def connect_voice_channel(client, discord, channel_id: int):
    """Connect to a server voice channel or a group DM call (DM/group voice has no guild)."""
    channel = client.get_channel(channel_id) or await client.fetch_channel(channel_id)
    if not hasattr(channel, "connect"):
        raise ValueError("not a voice channel (use a server voice channel or a group DM)")
    voice = next((v for v in client.voice_clients
                  if getattr(getattr(v, "channel", None), "id", None) == channel.id), None)
    if voice:
        if voice.is_connected():
            if getattr(voice.channel, "id", None) == channel.id:
                return voice
            with contextlib.suppress(Exception):
                await voice.move_to(channel)
                return voice
            with contextlib.suppress(Exception):
                await voice.disconnect(force=True)
            voice = None
            await asyncio.sleep(1.0)
        else:
            with contextlib.suppress(Exception):
                await voice.disconnect(force=True)
            voice = None
            await asyncio.sleep(1.0)
    last_error: Exception | None = None
    for attempt in range(3):
        try:
            return await channel.connect(reconnect=False, timeout=60.0)
        except Exception as error:
            last_error = error
            close_code = getattr(error, "code", None) or getattr(error, "close_code", None)
            if close_code == 4006 and attempt < 2:
                print(f"[voice] close 4006 on attempt {attempt + 1}; retrying cleanly...")
                await asyncio.sleep(2.0)
                continue
            raise
    raise last_error or ValueError("voice connect failed")


def ensure_voice_support(discord) -> None:
    install = 'python -m pip install -U "discord.py-self[voice]"'
    state = getattr(discord, "voice_state", None)
    voice_module = getattr(discord, "voice_client", None)
    if not state or not hasattr(getattr(state, "VoiceConnectionState", None), "max_dave_protocol_version"):
        raise ValueError("Outdated Discord voice library. Run: " + install)
    if not getattr(state, "has_dave", False):
        raise ValueError("DAVE encryption is missing. Run: " + install + "; restart the script")
    if not getattr(voice_module, "has_nacl", False):
        raise ValueError("Voice encryption support is missing. Run: " + install + "; restart the script")


def configure_voice_logging() -> None:
    import logging
    from logging.handlers import RotatingFileHandler

    class PrivateFormatter(logging.Formatter):
        def format(self, record):
            text = super().format(record)
            token = resolve_token()
            if token:
                text = text.replace(token, "[REDACTED]")
            return re.sub(r"(?i)(authorization[=: ]+|token[=: ]+)[^\s&]+", r"\1[REDACTED]", text)

    formatter = PrivateFormatter("%(asctime)s [%(name)s] %(levelname)s: %(message)s")
    handlers = [logging.StreamHandler()]
    try:
        handlers.append(RotatingFileHandler(ROOT / "voice-diagnostics.log", maxBytes=262144, backupCount=2, encoding="utf-8"))
    except OSError:
        pass  
    for handler in handlers:
        handler.setFormatter(formatter)
    for name in ("discord.voice_state", "discord.voice_client", "discord.player", "discord.gateway", "swag.voice"):
        logger = logging.getLogger(name)
        for handler in logger.handlers[:]:
            logger.removeHandler(handler)
        # gateway scrie fiecare close code (1001 Cloudflare etc.) ca INFO: il tinem la WARNING
        logger.setLevel(logging.WARNING if name == "discord.gateway" else logging.INFO)
        logger.propagate = False
        for handler in handlers:
            logger.addHandler(handler)
    logging.getLogger("asyncio").setLevel(logging.ERROR)  # sterge "executor did not finish joining"


async def verify_voice_connection(voice) -> None:
    await asyncio.sleep(2.0)
    if not voice.is_connected():
        raise ValueError("Voice disconnected immediately. Check voice-diagnostics.log for the close code; DAVE requires discord.py-self[voice]")


def voice_playback_finished(error) -> None:
    if error:
        import logging
        logging.getLogger("swag.voice").error("Audio playback failed: %s", error)


def play_silent_audio(voice, discord) -> None:
    class SilentAudio(discord.AudioSource):
        def read(self) -> bytes:
            return b"\xf8\xff\xfe"

        def is_opus(self) -> bool:
            return True

    source = SilentAudio()
    voice.stop()
    try:
        voice.play(source, after=voice_playback_finished)
    except Exception:
        source.cleanup()
        raise


def validate_audio_file(source_path: Path, ffmpeg: str) -> None:
    if shutil.which(ffmpeg) is None and not Path(ffmpeg).is_file():
        raise RuntimeError(f"ffmpeg not found ({ffmpeg}); install FFmpeg or set FFMPEG_PATH")
    run_media_process([
        ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error",
        "-i", str(source_path), "-map", "0:a:0", "-t", "0.25",
        "-vn", "-sn", "-dn", "-c:a", "libopus", "-b:a", "128k",
        "-ar", "48000", "-ac", "2", "-f", "null", os.devnull,
    ], 20)


def play_looping_audio(voice, source_path: Path, discord, ffmpeg: str, volume: float) -> None:
    if source_path.suffix.lower() not in {".mp3", ".ogg", ".wav", ".m4a", ".opus"}:
        raise ValueError("unsupported audio")
    # Send Opus directly: PCM playback also needs a system libopus encoder, which
    # is missing on several hosts and otherwise fails after the success message.
    source = discord.FFmpegOpusAudio(
        str(source_path), executable=ffmpeg, bitrate=128,
        before_options="-nostdin -hide_banner -loglevel error -stream_loop -1",
        options=f"-vn -sn -dn -af volume={volume:.3f}",
    )
    source.swag_source_path = source_path
    voice.stop()
    try:
        voice.play(source, after=voice_playback_finished)
    except Exception:
        source.cleanup()
        raise


async def resolve_profile_user(message, args, client, discord):
    if len(args) > 1:
        raise ValueError("use a user ID or mention")
    if args:
        raw = args[0].strip()
        if re.fullmatch(r"(?:<@!?)?[0-9]{15,25}>?", raw):
            target_id = user_id(raw)
        else:
            name = raw.lstrip("@").casefold()
            candidates = list(getattr(message, "mentions", [])) + list(client.users)
            guild = getattr(message, "guild", None)
            if guild:
                candidates += list(guild.members)
            matches = {u.id: u for u in candidates if name in {
                str(u).casefold(), str(getattr(u, "name", "")).casefold(),
                str(getattr(u, "global_name", "")).casefold(),
                str(getattr(u, "display_name", "")).casefold(),
            }}
            if len(matches) != 1:
                raise ValueError("name not found or ambiguous; use the user ID")
            target_id = next(iter(matches))
    else:
        target = None
        reference = getattr(message, "reference", None)
        if reference:
            resolved = getattr(reference, "resolved", None)
            if not getattr(resolved, "author", None) and getattr(reference, "message_id", None):
                resolved = await message.channel.fetch_message(reference.message_id)
            target = getattr(resolved, "author", None)
        target = target or (message.mentions[0] if message.mentions else None)
        target = target or getattr(message.channel, "recipient", None) or client.user
        target_id = target.id
    try:
        return await client.fetch_user(target_id)
    except discord.HTTPException:
        cached = client.get_user(target_id)
        if cached:
            return cached
        guild = getattr(message, "guild", None)
        if guild:
            member = guild.get_member(target_id)
            if member:
                return member
        raise


async def send_profile_image(channel, asset, discord, filename: str) -> None:
    if isinstance(asset, str):
        await channel.send(asset, allowed_mentions=discord.AllowedMentions.none())
        return
    asset = asset.replace(size=4096)
    extension = "gif" if asset.is_animated() else "png"
    file = None
    try:
        file = await asyncio.wait_for(asset.to_file(filename=f"{filename}.{extension}"), timeout=20)
        await channel.send(file=file, allowed_mentions=discord.AllowedMentions.none())
        return
    except (discord.HTTPException, OSError, asyncio.TimeoutError):
        pass
    finally:
        if file is not None:
            file.close()
    await channel.send(asset.url, allowed_mentions=discord.AllowedMentions.none())


async def resolve_profile_guild(message, args, client, discord):
    if len(args) > 1:
        raise ValueError("use one server ID")
    if args:
        guild_id = discord_id(args[0])
        cached = client.get_guild(guild_id)
    else:
        cached = message.guild
        if not cached:
            raise ValueError("specify the server ID")
        guild_id = cached.id
    try:
        return await client.fetch_guild(guild_id, with_counts=True)
    except discord.HTTPException:
        if cached:
            return cached
        return await client.fetch_guild_preview(guild_id)


async def run_profile_command(command, args, message, client, discord) -> bool:
    if command not in {"avatar", "av", "banner", "info", "serverav", "serverbanner", "serverinfo"}:
        return False
    try:
        if command in {"avatar", "av", "banner", "info"}:
            supplied_hash = None
            words = list(args)
            if command in {"avatar", "av", "banner"} and len(words) == 2:
                if not re.fullmatch(r"(?:a_)?[0-9a-fA-F]{16,64}", words[1]):
                    raise ValueError("invalid hash; use ID [image_hash]")
                supplied_hash = words.pop()
            if supplied_hash:
                target_id = user_id(words[0])
                kind = "banners" if command == "banner" else "avatars"
                extension = "gif" if supplied_hash.startswith("a_") else "png"
                url = f"https://cdn.discordapp.com/{kind}/{target_id}/{supplied_hash}.{extension}?size=4096"
                await send_profile_image(message.channel, url, discord, "banner" if command == "banner" else "avatar")
                return True
            user = await resolve_profile_user(message, words, client, discord)
            if command in {"avatar", "av"}:
                asset = getattr(user, "avatar", None)
                if not asset and message.guild:
                    member = message.guild.get_member(user.id)
                    if member:
                        asset = getattr(member, "guild_avatar", None)
                asset = asset or user.display_avatar
                await send_profile_image(message.channel, asset, discord, "avatar")
            elif command == "banner":
                asset = getattr(user, "banner", None)
                if not asset:
                    profile = await client.fetch_user_profile(
                        user.id, with_mutual_guilds=False, with_mutual_friends=False,
                    )
                    asset = getattr(profile, "banner", None)
                if asset:
                    await send_profile_image(message.channel, asset, discord, "banner")
                else:
                    pass  # No confirmation or diagnostic message in chat.
            else:
                await message.channel.send(
                    f"{user}\nid: {user.id}\ndisplay name: {getattr(user, 'global_name', None) or user.name}\n"
                    f"created: {user.created_at:%Y-%m-%d}\nbot: {'yes' if user.bot else 'no'}",
                    allowed_mentions=discord.AllowedMentions.none(),
                )
        else:
            guild = await resolve_profile_guild(message, args, client, discord)
            if command in {"serverav", "serverbanner"}:
                asset = getattr(guild, "icon" if command == "serverav" else "banner", None)
                if asset:
                    await send_profile_image(message.channel, asset, discord, command)
                else:
                    pass  # No confirmation or diagnostic message in chat.
            else:
                members = getattr(guild, "approximate_member_count", None)
                if members is None:
                    members = getattr(guild, "member_count", None)
                channels = getattr(guild, "channels", None)
                await message.channel.send(
                    f"{guild.name}\nid: {guild.id}\nowner: {getattr(guild, 'owner_id', None) or 'unavailable'}\n"
                    f"created: {guild.created_at:%Y-%m-%d}\nmembers: {members if members is not None else 'unavailable'}\n"
                    f"channels: {len(channels) if channels is not None else 'unavailable'}",
                    allowed_mentions=discord.AllowedMentions.none(),
                )
    except discord.NotFound:
        pass  # No confirmation or diagnostic message in chat.
    except discord.Forbidden:
        pass  # No confirmation or diagnostic message in chat.
    except discord.HTTPException as error:
        pass  # No confirmation or diagnostic message in chat.
    return True


class AfkCheck:

    WATCH_SECONDS = 30 * 60
    MIN_GAP_SECONDS = 5.0

    def __init__(self, client, discord):
        self.client = client
        self.discord = discord
        self.enabled = False
        self.phrases: list[str] = []
        self.index = 0
        self.watch: dict[tuple[int, int], dict[str, float]] = {}

    def saved_lines(self) -> list[str]:
        try:
            lines = AFKCHECK_NOTES_FILE.read_text(encoding="utf-8").splitlines()
        except FileNotFoundError:
            return []
        return [line.strip()[:1900] for line in lines if line.strip()][:500]

    def load_phrases(self) -> None:
        self.phrases = self.saved_lines() or list(AFKCHECK_DEFAULT_PHRASES)

    def next_phrase(self) -> str:
        if not self.phrases:
            self.load_phrases()
        phrase = self.phrases[self.index % len(self.phrases)]
        self.index = (self.index + 1) % len(self.phrases)
        return phrase

    @staticmethod
    def is_counting_message(content: str) -> bool:
        lines = [line.strip() for line in content.splitlines() if line.strip()]
        return bool(lines) and len(lines) <= 60 and all(
            re.fullmatch(r"\d{1,6}[.,)\-]?\s*", line) for line in lines
        )

    async def replies_to_me(self, message) -> bool:
        reference = getattr(message, "reference", None)
        if reference is None or not self.client.user:
            return False
        resolved = getattr(reference, "resolved", None)
        if getattr(resolved, "author", None) is not None:
            return resolved.author.id == self.client.user.id
        message_id = getattr(reference, "message_id", None)
        if not message_id:
            return False
        try:
            original = await message.channel.fetch_message(message_id)
            return original.author.id == self.client.user.id
        except Exception:
            return False

    async def reply(self, message) -> None:
        try:
            await message.reply(
                self.next_phrase(),
                mention_author=False,
                allowed_mentions=self.discord.AllowedMentions.none(),
            )
        except Exception as error:
            print(f"[afkcheck] reply failed: {error}")

    async def handle_incoming(self, message) -> bool:
        if not self.enabled or not self.client.user or not message.content:
            return False
        key = (message.channel.id, message.author.id)
        is_check = re.search(r"\bafk\s*check\b", message.content, re.IGNORECASE) is not None
        if is_check:
            mentions_me = any(
                getattr(user, "id", None) == self.client.user.id
                for user in (getattr(message, "mentions", []) or [])
            )
            if mentions_me or await self.replies_to_me(message):
                now = time.monotonic()
                self.watch[key] = {"until": now + self.WATCH_SECONDS, "last": now}
                await asyncio.sleep(random.uniform(1, 3))
                if self.enabled:
                    await self.reply(message)
                return True

        entry = self.watch.get(key)
        if entry is None or not self.is_counting_message(message.content):
            return False
        now = time.monotonic()
        if now > entry["until"]:
            self.watch.pop(key, None)
            return False
        if now - entry["last"] >= self.MIN_GAP_SECONDS:
            entry["last"] = now
            entry["until"] = now + self.WATCH_SECONDS
            await self.reply(message)
        return True

    def disable(self) -> None:
        self.enabled = False
        self.watch.clear()

    async def command(self, command: str, args: list[str], message) -> bool:
        if command == "afkcheck":
            if len(args) > 1 or (args and args[0].lower() not in {"on", "off"}):
                raise ValueError("afkcheck [on|off]")
            self.enabled = (args[0].lower() == "on") if args else not self.enabled
            if self.enabled:
                self.load_phrases()
                self.index = 0
            else:
                self.watch.clear()
            await message.channel.send(
                f"-# afkcheck {'on' if self.enabled else 'off'}",
                allowed_mentions=self.discord.AllowedMentions.none(),
            )
            return True
        return False


class Automation:

    LOOP_KINDS = {"channel", "repeat", "beef", "spiced"}
    TARGET_KINDS = {"reply", "mock", "copymsg"}

    def __init__(self, client, discord):
        self.client = client
        self.discord = discord
        self.loops: dict[tuple[str, int], dict] = {}
        self.targets: dict[tuple[str, int, int], dict] = {}
        self.delays = {kind: 3.0 for kind in self.LOOP_KINDS}
        self.reply_delay = 2.0
        self.reply_gap = 1.5

    async def confirm(self, message, text: str) -> None:
        await message.channel.send(f"-# {text}"[:1900], allowed_mentions=self.discord.AllowedMentions.none())

    async def channel(self, channel_id: int):
        channel = self.client.get_channel(channel_id) or await self.client.fetch_channel(channel_id)
        if not hasattr(channel, "send"):
            raise ValueError("invalid text channel")
        return channel

    def next_line(self, entry: dict) -> str:
        lines = entry["lines"]
        line = lines[entry["index"] % len(lines)]
        entry["index"] = (entry["index"] + 1) % len(lines)
        return line

    async def start_loop(self, message, kind: str, channel_id: int, targets: list[int], args: list[str]) -> None:
        if len(targets) > 10:
            raise ValueError("maximum 10 mentioned users")
        default_file = {"channel": "spam.txt", "repeat": "spam.txt", "beef": "beef.txt", "spiced": "spam.txt"}[kind]
        text, lines, pad_name = extract_payload(args, default_file)
        await self.channel(channel_id)
        key = (kind, channel_id)
        if key in self.loops:
            await self.stop_loop(key)
        entry = {
            "lines": lines,
            "index": 0,
            "targets": targets,
            "delay": self.delays[kind],
            "stopped": False,
            "pad_name": pad_name,
            "started_at": time.time(),
        }
        self.loops[key] = entry
        entry["task"] = asyncio.create_task(self.run_loop(key, entry))
        suffix = f" | notepad: {pad_name}" if pad_name else ""
        await self.confirm(message, f"{kind} started in {channel_id} | delay {entry['delay']:g}s{suffix}")

    async def run_loop(self, key: tuple[str, int], entry: dict) -> None:
        kind, channel_id = key
        failures = 0
        try:
            while not entry["stopped"] and self.loops.get(key) is entry:
                line = self.next_line(entry).strip()
                if line:
                    mentions = " ".join(f"<@{target}>" for target in entry["targets"])
                    content = f"{mentions} {line}" if mentions else line
                    try:
                        channel = await self.channel(channel_id)
                        if hasattr(channel, "trigger_typing"):
                            with contextlib.suppress(Exception):
                                await channel.trigger_typing()
                        await channel.send(
                            content[:1990],
                            allowed_mentions=self.discord.AllowedMentions(
                                everyone=False, roles=False, users=True, replied_user=False
                            ),
                        )
                        failures = 0
                    except asyncio.CancelledError:
                        raise
                    except Exception as error:
                        failures += 1
                        status = getattr(error, "status", None)
                        if failures == 1 or failures % 10 == 0:
                            print(f"[{kind}] send failed in {channel_id} (x{failures}): {error}")
                        # 403 = nu mai ai acces in canal, 404 = canal sters: opreste loop-ul
                        if status in (403, 404) or failures >= 5:
                            print(f"[{kind}] loop oprit in {channel_id}: {error}")
                            await self.stop_loop(key)
                            return
                await asyncio.sleep(entry["delay"])
        except asyncio.CancelledError:
            raise

    async def stop_loop(self, key: tuple[str, int]) -> bool:
        entry = self.loops.pop(key, None)
        if not entry:
            return False
        entry["stopped"] = True
        task = entry.get("task")
        if task:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        return True

    async def stop_loops(self, kind: str, channel_id: int | None = None) -> int:
        keys = [key for key in self.loops if key[0] == kind and (channel_id is None or key[1] == channel_id)]
        for key in keys:
            await self.stop_loop(key)
        return len(keys)

    async def stop_all_loops(self) -> int:
        keys = list(self.loops)
        for key in keys:
            await self.stop_loop(key)
        return len(keys)

    def add_target(self, kind: str, channel_id: int, target_id: int, lines: list[str], delay: float | None = None) -> None:
        key = (kind, channel_id, target_id)
        self.targets[key] = {
            "lines": lines,
            "index": 0,
            "last": 0.0,
            "busy": False,
            "delay": delay,
        }

    def stop_targets(self, kind: str, channel_id: int | None, target_id: int | None) -> int:
        keys = [
            key for key in self.targets
            if key[0] == kind
            and (channel_id is None or key[1] == channel_id)
            and (target_id is None or key[2] == target_id)
        ]
        for key in keys:
            del self.targets[key]
        return len(keys)

    def parse_stop_target(self, kind: str, args: list[str], client=None, guild=None) -> tuple[int | None, int | None]:
        if not args or args[0].lower() == "all":
            return None, None
        channel_id = discord_id(args[0], channel=True)
        if len(args) > 1:
            target_id = user_id(args[1])
            if client is not None:
                with contextlib.suppress(ValueError):
                    target_id = resolve_user_id(args[1], client, guild)
        else:
            target_id = None
        if len(args) > 2:
            raise ValueError(f"stop{kind} [channel_id] [user_id]")
        return channel_id, target_id

    async def handle_incoming(self, message) -> bool:
        if not message.content or not message.content.strip():
            return False
        for kind in ("reply", "mock", "copymsg"):
            key = (kind, message.channel.id, message.author.id)
            entry = self.targets.get(key)
            if not entry:
                continue
            now = time.monotonic()
            if entry["busy"] or now - entry["last"] < max(1.5, self.reply_gap):
                return True
            entry["busy"] = True
            entry["last"] = now
            try:
                if kind == "mock":
                    content = mock_text(message.content)
                elif kind == "copymsg":
                    content = message.content
                else:
                    content = self.next_line(entry)
                content = content.strip()[:1900]
                if not content:
                    return True
                if hasattr(message.channel, "trigger_typing"):
                    with contextlib.suppress(Exception):
                        await message.channel.trigger_typing()
                delay = self.reply_delay if kind == "reply" else 0.5
                if entry["delay"] is not None:
                    delay = entry["delay"]
                if delay:
                    await asyncio.sleep(delay)
                if self.targets.get(key) is not entry:
                    return True
                await message.reply(
                    content,
                    mention_author=False,
                    allowed_mentions=self.discord.AllowedMentions.none(),
                )
            except asyncio.CancelledError:
                raise
            except Exception as error:
                print(f"[{kind}] reply failed: {error}")
            finally:
                entry["busy"] = False
                entry["last"] = time.monotonic()
            return True
        return False

    async def command(self, command: str, args: list[str], message) -> bool:
        if command in {"startchannel", "startrepeat", "beef", "startspiced"}:
            if not args:
                raise ValueError(f"{command} <channel_id> [user] <text|name.txt>")
            kind = {"startchannel": "channel", "startrepeat": "repeat", "beef": "beef", "startspiced": "spiced"}[command]
            channel_id = discord_id(args[0], channel=True)
            targets: list[int] = []
            rest: list[str] = []
            for word in args[1:]:
                try:
                    target = user_id(word)
                except ValueError:
                    try:
                        target = resolve_user_id(word, self.client, message.guild)
                    except ValueError:
                        rest.append(word)
                        continue
                if target not in targets:
                    targets.append(target)
            if kind in {"beef", "spiced"} and not targets:
                raise ValueError(f"{command} <channel_id> <user_id ...> <text|name.txt>")
            await self.start_loop(message, kind, channel_id, targets, rest)
            return True

        if command in {"stopchannel", "stoprepeat", "stopbeef", "stopspiced"}:
            kind = command[4:]
            channel_id = None if not args or args[0].lower() == "all" else discord_id(args[0], channel=True)
            count = await self.stop_loops(kind, channel_id)
            await self.confirm(message, f"{kind} stopped: {count} loops")
            return True

        if command in {"delay", "delaychannel", "delayrepeat", "delaybeef", "delayspiced"}:
            seconds = delay_seconds(args[0] if args else "")
            if command == "delay":
                for kind in self.LOOP_KINDS:
                    self.delays[kind] = seconds
                for entry in self.loops.values():
                    entry["delay"] = seconds
            else:
                kind = command[5:]
                self.delays[kind] = seconds
                for (loop_kind, _), entry in self.loops.items():
                    if loop_kind == kind:
                        entry["delay"] = seconds
            await self.confirm(message, f"{command}: {seconds:g}s")
            return True

        if command in {"loops", "loopinfo"}:
            lines = [
                f"{kind}: channel {channel_id} | delay {entry['delay']:g}s | line {entry['index'] + 1}"
                for (kind, channel_id), entry in self.loops.items()
            ]
            lines.extend(
                f"{kind}: channel {channel_id} | user {target_id} | delay "
                f"{(entry['delay'] if entry['delay'] is not None else self.reply_delay if kind == 'reply' else 0.5):g}s"
                for (kind, channel_id, target_id), entry in self.targets.items()
            )
            if not lines:
                await self.confirm(message, "no active loops or replies")
            else:
                page = ""
                for line in lines:
                    formatted = f"-# {line}\n"
                    if len(page) + len(formatted) > 1900:
                        await message.channel.send(page.rstrip(), allowed_mentions=self.discord.AllowedMentions.none())
                        page = ""
                    page += formatted
                if page:
                    await message.channel.send(page.rstrip(), allowed_mentions=self.discord.AllowedMentions.none())
            return True

        if command == "stopallloops":
            count = await self.stop_all_loops()
            await self.confirm(message, f"loops stopped: {count}")
            return True

        if command in {"reply", "mock", "copymsg"}:
            if len(args) < 2:
                raise ValueError(f"{command} <channel_id> <user_id> [text|name.txt]")
            channel_id = discord_id(args[0], channel=True)
            target_id = resolve_user_id(args[1], self.client, message.guild)
            await self.channel(channel_id)
            if command == "reply":
                _, lines, _ = extract_payload(args[2:], "reply.txt")
            else:
                if len(args) != 2:
                    raise ValueError(f"{command} <channel_id> <user_id>")
                lines = []
            self.add_target(command, channel_id, target_id, lines)
            await self.confirm(message, f"{command} active | channel {channel_id} | user {target_id}")
            return True

        if command in {"stopreply", "stopmock", "stopcopy"}:
            kind = {
                "stopreply": "reply",
                "stopmock": "mock",
                "stopcopy": "copymsg",
            }[command]
            channel_id, target_id = self.parse_stop_target(kind, args, self.client, message.guild)
            count = self.stop_targets(kind, channel_id, target_id)
            await self.confirm(message, f"{kind} stopped: {count} targets")
            return True

        if command == "clearall":
            loops = await self.stop_all_loops()
            targets = len(self.targets)
            self.targets.clear()
            await self.confirm(message, f"cleared: {loops} loops, {targets} targets")
            return True

        return False


class NitroSniper:

    GIFT_RE = re.compile(r"(?:discord(?:app)?\.com\/gifts?|discord\.gift)\/([a-zA-Z0-9-]{8,32})", re.I)

    def __init__(self, bot: "BotInstance"):
        self.bot = bot
        self.seen: set[str] = set()

    async def check_message(self, message) -> None:
        if not self.bot.nitro_sniper:
            return
        text = message.content or ""
        for embed in getattr(message, "embeds", []) or []:
            text += " " + str(getattr(embed, "url", "") or "") + " " + str(getattr(embed, "description", "") or "")
        if "gift" not in text.lower():
            return
        for match in self.GIFT_RE.finditer(text):
            code = match.group(1)
            if code in self.seen:
                continue
            self.seen.add(code)
            await self._claim(code, message)

    async def _claim(self, code: str, message) -> None:
        import aiohttp
        url = f"https://discord.com/api/v9/entitlements/gift-codes/{code}/redeem"
        headers = {"Authorization": self.bot.token, "Content-Type": "application/json"}
        payload = {"channel_id": str(message.channel.id), "payment_source_id": None}
        try:
            async with aiohttp.ClientSession() as session:
                async with session.post(url, json=payload, headers=headers,
                                        timeout=aiohttp.ClientTimeout(total=10)) as resp:
                    if resp.status in (200, 204):
                        self.bot.nitro_claimed += 1
                        self.bot.nitro_log.appendleft(f"CLAIMED {code}")
                        print(f"[sniper] index {self.bot.index} CLAIMED: {code}")
                    else:
                        self.bot.nitro_missed += 1
                        try:
                            data = await resp.json()
                            reason = data.get("message", f"HTTP {resp.status}")
                        except Exception:
                            reason = f"HTTP {resp.status}"
                        self.bot.nitro_log.appendleft(f"missed {code}: {reason}")
        except Exception as error:
            self.bot.nitro_missed += 1
            self.bot.nitro_log.appendleft(f"error {code}: {str(error)[:50]}")



REPORT_REASONS = {
    "illegal": 0,
    "harassment": 1,
    "spam": 2,
    "phishing": 2,
    "violence": 3,
    "selfharm": 4,
    "nsfw": 5,
    "other": 6,
}


def parse_report_reason(value: str) -> int:
    lowered = value.strip().lower()
    if lowered in REPORT_REASONS:
        return REPORT_REASONS[lowered]
    if lowered.isdigit() and 0 <= int(lowered) <= 6:
        return int(lowered)
    raise ValueError("invalid reason; use: " + ", ".join(REPORT_REASONS) + " (or 0-6)")


async def massreport_command(bot: BotInstance, args: list[str], message, client, discord) -> bool:
    if len(args) != 3:
        raise ValueError("massreport <channel_id> <user_id> <reason>")
    channel_id = discord_id(args[0], channel=True)
    target_id = resolve_user_id(args[1], client, getattr(message, "guild", None))
    reason = parse_report_reason(args[2])
    channel = client.get_channel(channel_id) or await client.fetch_channel(channel_id)
    guild = getattr(channel, "guild", None)
    if guild is None:
        raise ValueError("reports only work in server channels")
    try:
        recent = [m async for m in channel.history(limit=100)]
    except discord.Forbidden:
        raise ValueError("no access to channel history")
    targets = [m for m in recent if m.author and m.author.id == target_id][:5]
    if not targets:
        raise ValueError("no recent messages from that user in this channel")
    accounts = [entry for entry in MANAGER.bots.values()
                if entry.client and entry.client.user and entry.client.user.id != target_id]
    if not accounts:
        raise ValueError("no other accounts connected")

    async def report_one(entry: BotInstance, target_message) -> str:
        try:
            payload = {
                "message_id": str(target_message.id),
                "channel_id": str(channel_id),
                "guild_id": str(guild.id),
                "reason": reason,
            }
            route = discord.http.Route("POST", "/report")
            response = await entry.client.http.request(route, json=payload)
            if isinstance(response, dict) and "id" in response:
                return "ok"
            if response in (None, {}, 204):
                return "ok"
            return f"fail idx {entry.index}: unexpected response {str(response)[:60]}"
        except Exception as error:
            return f"fail idx {entry.index}: {str(error)[:60]}"

    results = await asyncio.gather(
        *(report_one(entry, m) for m in targets for entry in accounts))
    ok = sum(1 for result in results if result == "ok")
    fail = len(results) - ok
    lines = [
        f"massreport: {ok} sent | {fail} failed | "
        f"{len(targets)} messages x {len(accounts)} accounts (reason {reason})"
    ]
    lines.extend(result for result in results if result.startswith("fail"))
    await message.channel.send("\n".join(lines)[:1900],
                               allowed_mentions=discord.AllowedMentions.none())
    return True


class BotInstance:

    def __init__(self, token: str, index: int, has_commands: bool):
        self.token = token
        self.index = index
        self.has_commands = has_commands
        self.client = None
        self.automation: Automation | None = None
        self.afkcheck: AfkCheck | None = None
        self.presences: PresenceManager | None = None
        self.group_tools: GroupTools | None = None
        self.antitrap: AntiTrap | None = None
        self.text_modes: TextModes | None = None
        self.script_messages: ScriptMessages | None = None
        self.voice_flags: dict[int, dict[str, bool]] = {}
        self.volume = 1.0
        self.snipe_cache: dict[int, dict] = {}
        self.nitro_sniper = False
        self.nitro_claimed = 0
        self.nitro_missed = 0
        self.nitro_log: deque = deque(maxlen=30)
        self.nitro: NitroSniper | None = None


class MultiBotManager:

    def __init__(self):
        self.bots: dict[int, BotInstance] = {}

    def add_bot(self, token: str, index: int, has_commands: bool) -> BotInstance:
        if index in self.bots:
            raise ValueError(f"index {index} already in use")
        bot = BotInstance(token, index, has_commands)
        self.bots[index] = bot
        return bot

    def remove_bot(self, index: int) -> bool:
        bot = self.bots.pop(index, None)
        if bot and bot.client:
            asyncio.create_task(self._close_client(bot.client))
        return bot is not None

    async def _close_client(self, client) -> None:
        with contextlib.suppress(Exception):
            await client.close()

    def get_bot(self, index: int) -> BotInstance | None:
        return self.bots.get(index)


MANAGER = MultiBotManager()
VIDEO = VideoStreamer()


class RoutedMessage:

    def __init__(self, channel, author, content: str):
        self.channel = channel
        self.author = author
        self.content = content
        self.guild = getattr(channel, "guild", None)
        self.attachments: list = []
        self.mentions: list = []
        self.reference = None
        self.nonce = None

    async def edit(self, **kwargs) -> None:
        return None


def current_voice(client, guild=None):
    if guild is not None:
        return next((voice for voice in client.voice_clients if voice.guild.id == guild.id), None)
    return client.voice_clients[0] if client.voice_clients else None


def voice_flags_key(voice) -> int:
    channel = getattr(voice, "channel", None)
    key = getattr(channel, "id", None)
    return key if key is not None else id(voice)


def flags_for(bot: BotInstance, voice) -> dict[str, bool]:
    key = voice_flags_key(voice)
    flags = bot.voice_flags.get(key)
    if flags is None:
        guild = getattr(voice, "guild", None)
        me = getattr(guild, "me", None)
        state = getattr(me, "voice", None)
        flags = {
            "mute": bool(getattr(state, "self_mute", False)),
            "deaf": bool(getattr(state, "self_deaf", False)),
            "video": bool(getattr(state, "self_video", False)),
            "stream": False,
        }
        bot.voice_flags[key] = flags
    return flags


async def push_voice_state(bot: BotInstance, voice, **changes: bool) -> dict[str, bool]:
    flags = flags_for(bot, voice)
    flags.update(changes)
    guild = getattr(voice, "guild", None)
    if guild is None or not hasattr(guild, "change_voice_state"):
        raise ValueError("mute/deaf only works in server voice channels")
    await guild.change_voice_state(
        channel=voice.channel,
        self_mute=flags["mute"],
        self_deaf=flags["deaf"],
        self_video=flags["video"],
    )
    return flags


def stream_key(bot: BotInstance, voice) -> str:
    guild = getattr(voice, "guild", None)
    guild_id = getattr(guild, "id", "@me")
    return f"guild:{guild_id}:{voice.channel.id}:{bot.client.user.id}"


async def set_screenshare(bot: BotInstance, voice, enabled: bool) -> None:
    flags = flags_for(bot, voice)
    client = bot.client
    guild = getattr(voice, "guild", None)
    guild_id = getattr(guild, "id", None)
    if guild_id is None:
        flags["stream"] = enabled
        return  # DM/group DM calls have no go-live stream key; video runs via the Node helper.
    if enabled:
        await client.ws.send_as_json({"op": 18, "d": {
            "type": "guild",
            "guild_id": str(guild_id),
            "channel_id": str(voice.channel.id),
            "preferred_region": None,
        }})
    elif flags["stream"]:
        await client.ws.send_as_json({"op": 19, "d": {"stream_key": stream_key(bot, voice)}})
    flags["stream"] = enabled


def on_off(command: str, args: list[str], current: bool) -> bool:
    if len(args) > 1 or (args and args[0].lower() not in {"on", "off"}):
        raise ValueError(f"{command} <on|off>")
    return (args[0].lower() == "on") if args else not current


def parse_video_command(kind: str, args: list[str]) -> tuple[bool, str]:
    if len(args) == 1 and args[0].lower() in {"off", "stop"}:
        return False, ""
    # Explicit on without media uses the helper's generated black video.
    if args and args[0].lower() == "on":
        args = args[1:]
        if not args:
            return True, ""
    if len(args) != 1:
        raise ValueError(f"{kind} <on [image/video link]|image/video link|off>")
    link = args[0].strip()
    if not re.fullmatch(r"https?://\S+", link, re.IGNORECASE):
        raise ValueError("link must be an http/https URL (image or video), not a channel ID")
    return True, link


def require_connected_voice(client, guild=None):
    voice = current_voice(client, guild) or current_voice(client)
    if voice is None or not voice.is_connected() or getattr(voice, "channel", None) is None:
        raise ValueError("join voice first; camera/screenshare only use your current voice connection")
    return voice


async def play_file(bot: BotInstance, voice, name: str) -> None:
    if not voice.is_connected():
        raise ValueError("voice is not connected; use join again")
    source_path = resolve_local_file(name)
    await asyncio.to_thread(validate_audio_file, source_path, FFMPEG)
    if getattr(voice.channel, "guild", None) is not None:
        await push_voice_state(bot, voice, mute=False, deaf=False)
    play_looping_audio(voice, source_path, bot.discord_module, FFMPEG, bot.volume)
    await asyncio.sleep(0.35)
    if not voice.is_playing():
        raise RuntimeError("audio stopped during startup; check the file and voice-diagnostics.log")


def parse_volume(args: list[str]) -> float:
    if len(args) != 1:
        raise ValueError("volume <0-100>")
    try:
        value = int(args[0])
    except ValueError:
        raise ValueError("volume <0-100>") from None
    if not 0 <= value <= 100:
        raise ValueError("volume must be between 0 and 100")
    return value / 100


async def dispatch(bot: BotInstance, message, client, discord) -> None:
    global CURRENT_PREFIX
    command, args = parse_command(message.content, CURRENT_PREFIX)
    if command is None:
        return
    try:
        if command in {"mock", "reverse"} and (not args or (len(args) == 1 and args[0].lower() in {"on", "off"})):
            value = bot.text_modes.toggle(command, args)
            await message.channel.send(f"-# {command} {'on' if value else 'off'}",
                                       allowed_mentions=discord.AllowedMentions.none())
            return
        if command == "modes":
            await message.channel.send(f"-# {bot.text_modes.describe()}",
                                       allowed_mentions=discord.AllowedMentions.none())
            return
        if command in {"antitrap", "antigc"}:
            await bot.antitrap.command(args, message, client, discord)
            return
        if await bot.presences.command(command, args, message):
            return
        if await bot.group_tools.command(command, args, message):
            return
        if await bot.afkcheck.command(command, args, message):
            return
        if command == "clearall":
            bot.afkcheck.disable()
        if await bot.automation.command(command, args, message):
            return
        if await run_manual_command(command, args, message, client, discord):
            return
        if await run_extra_command(command, args, message, client, discord, current_voice(client, message.guild)):
            return
        if command in {"help", "list", "cmds"}:
            await send_help(message, discord, " ".join(args) if args else None)
            return

        if command == "prefix":
            if not args or len(args[0]) > 3 or args[0].isspace():
                pass  # No confirmation or diagnostic message in chat.
                return
            CURRENT_PREFIX = args[0]
            return

        if command == "ping":
            await message.channel.send(f"ping: {round(client.latency * 1000)}ms")
            return
        if command == "uptime":
            await message.channel.send(f"Uptime: {format_uptime(time.monotonic() - STARTED_AT)}")
            return
        if command in {"calc", "calculate"}:
            result = safe_calc(" ".join(args))
            await message.channel.send(str(result))
            return
        if command == "weather":
            await message.channel.send(fetch_weather(" ".join(args)))
            return
        if command == "pic":
            text, color = parse_pic_args(args)
            image = make_pic(text, color)
            await message.channel.send(file=discord.File(image, filename="pic.png"))
            return
        if command == "tts":
            await send_tts_audio(message.channel, args, discord)
            return
        if command in {"showfile", "showfiles"}:
            source = resolve_local_file(args[0] if args else "")
            if source.suffix.lower() != ".txt":
                raise ValueError("txt only")
            await message.channel.send(source.read_text(encoding="utf-8")[:1900])
            return

        if await run_profile_command(command, args, message, client, discord):
            return

        if command == "status":
            value = (args[0] if args else "").lower()
            statuses = {
                "online": discord.Status.online,
                "idle": discord.Status.idle,
                "dnd": discord.Status.dnd,
                "invisible": discord.Status.invisible,
            }
            if value not in statuses:
                raise ValueError("invalid status")
            await client.change_presence(status=statuses[value])
            return

        if command == "drag":
            if message.guild is None:
                raise ValueError("drag only works in a server")
            if len(args) != 2:
                raise ValueError("drag <@user|user_id> <target_voice_channel_id>")
            member_id = await resolve_user_id_async(args[0], client, message.guild)
            channel_id = discord_id(args[1], channel=True)
            member = message.guild.get_member(member_id) or await message.guild.fetch_member(member_id)
            target_channel = client.get_channel(channel_id) or await client.fetch_channel(channel_id)
            if not isinstance(target_channel, (discord.VoiceChannel, discord.StageChannel)):
                raise ValueError("target must be a voice channel")
            if not member.voice or not member.voice.channel:
                raise ValueError("the selected user is not connected to voice")
            await member.move_to(target_channel, reason="Voice move requested by the account owner")
            pass  # No confirmation or diagnostic message in chat.
            return
        if command in {"join", "voice", "vm", "vocal"}:
            ensure_voice_support(discord)
            raw_channel = args[0] if args else ""
            if not re.search(r"\d", raw_channel):
                raise ValueError("join <channel_id> [file.mp3]")
            channel_id = int(re.sub(r"\D", "", raw_channel))
            voice = await connect_voice_channel(client, discord, channel_id)
            with contextlib.suppress(Exception):
                await set_screenshare(bot, voice, False)
            bot.voice_flags.pop(voice_flags_key(voice), None)
            if len(args) > 1:
                await play_file(bot, voice, args[1])
            else:
                play_silent_audio(voice, discord)
            await verify_voice_connection(voice)
            pass  # No confirmation or diagnostic message in chat.
            return
        if command == "mp3":
            source = args[0] if len(args) == 1 else ""
            if not source:
                raise ValueError("mp3 <file.mp3|url>")
            if urllib.parse.urlparse(source).scheme in {"http", "https"}:
                await send_mp3_link(message, source, discord)
                return
            if re.match(r"^[a-z][a-z0-9+.-]*://", source, re.IGNORECASE):
                raise ValueError("only http/https links are supported")
            voice = current_voice(client, message.guild)
            if not voice:
                raise ValueError("join voice first, or provide an MP3/media URL")
            await play_file(bot, voice, source)
            pass  # No confirmation or diagnostic message in chat.
            return
        if command == "leave":
            VIDEO.stop_all(f"{bot.index}:")
            voice = current_voice(client, message.guild)
            if voice:
                with contextlib.suppress(Exception):
                    await set_screenshare(bot, voice, False)
                voice.stop()
                await voice.disconnect()
                bot.voice_flags.pop(voice_flags_key(voice), None)
            pass  # No confirmation or diagnostic message in chat.
            return
        if command in {"def", "undef", "mute", "unmute"}:
            voice = current_voice(client, message.guild)
            if not voice:
                raise ValueError("not in voice")
            change = {"def": ("deaf", True), "undef": ("deaf", False),
                      "mute": ("mute", True), "unmute": ("mute", False)}[command]
            await push_voice_state(bot, voice, **{change[0]: change[1]})
            return
        if command in {"screenshare", "share", "golive", "camera", "cam", "video"}:
            kind = "camera" if command in {"camera", "cam", "video"} else "screenshare"
            should_start, link = parse_video_command(kind, args)
            if not should_start:
                stopped = VIDEO.stop(f"{bot.index}:{kind}")
                pass  # No confirmation or diagnostic message in chat.
                return
            voice = require_connected_voice(client, message.guild)
            if getattr(voice.channel, "guild", None) is None:
                note = await VIDEO.start_dm(f"{bot.index}:{kind}", bot.token, voice.channel.id, link, FFMPEG)
            else:
                note = await VIDEO.start(f"{bot.index}:{kind}", bot.token, voice.guild.id, voice.channel.id, link, FFMPEG)
            pass  # No confirmation or diagnostic message in chat.
            return
        if command == "vcstate":
            voice = current_voice(client, message.guild)
            if not voice:
                raise ValueError("not in voice")
            flags = flags_for(bot, voice)
            status_parts = [f"{name}: {'on' if flags[key] else 'off'}" for name, key in (
                ("mute", "mute"), ("deaf", "deaf"))]
            for stream_kind in ("screenshare", "camera"):
                status_parts.append(f"{stream_kind}: {'on' if VIDEO.is_active(f'{bot.index}:{stream_kind}') else 'off'}")
            await message.channel.send("-# " + " | ".join(status_parts),
                                       allowed_mentions=discord.AllowedMentions.none())
            return
        if command in {"volume", "vol"}:
            bot.volume = parse_volume(args)
            voice = current_voice(client, message.guild)
            source_path = getattr(getattr(voice, "source", None), "swag_source_path", None)
            if voice and source_path is not None:
                play_looping_audio(voice, source_path, discord, FFMPEG, bot.volume)
            return

        if command == "choose":
            options = [item.strip() for item in " ".join(args).split("|") if item.strip()]
            if len(options) < 2:
                raise ValueError("two options required")
            await message.channel.send(random.choice(options))
            return
        if command == "dice":
            sides = int(args[0]) if args else 6
            if not 2 <= sides <= 100:
                raise ValueError("dice range")
            await message.channel.send(str(random.randint(1, sides)))
            return
        if command == "coinflip":
            await message.channel.send(random.choice(("heads", "tails")))
            return
        if command == "8ball":
            if not args:
                raise ValueError("missing question")
            await message.channel.send(random.choice(("yes", "no", "maybe", "ask again")))
            return
    except Exception as error:
        log_command_failure(command, error)


async def handle_multi_account_command(bot: BotInstance, command: str, args: list[str], message, client, discord) -> bool:
    if command == "whitelist":
        mentions = discord.AllowedMentions.none()
        if not args or args[0].lower() == "list":
            lines = WHITELIST.lines()
            text = "\n".join(f"-# {line}" for line in lines) if lines else "-# whitelist is empty"
            await message.channel.send(text, allowed_mentions=mentions)
            return True
        sub = args[0].lower()
        if sub in {"remove", "rem", "del", "delete"}:
            if len(args) != 2:
                await message.channel.send("whitelist remove <user_id>")
                return True
            target = user_id(args[1])
            if WHITELIST.remove(target):
                await message.channel.send(f"-# removed {target} from whitelist", allowed_mentions=mentions)
            else:
                await message.channel.send(f"-# {target} is not whitelisted", allowed_mentions=mentions)
            return True
        if sub == "clear":
            count = WHITELIST.clear()
            await message.channel.send(f"-# whitelist cleared ({count} removed)", allowed_mentions=mentions)
            return True
        target = user_id(args[0])
        if WHITELIST.add(target):
            await message.channel.send(
                f"-# whitelisted {target}; they can run every command from any chat with this account",
                allowed_mentions=mentions,
            )
        else:
            await message.channel.send(f"-# {target} is already whitelisted", allowed_mentions=mentions)
        return True

    if command == "massreport":
        await massreport_command(bot, args, message, client, discord)
        return True

    if command == "addtoken":
        if not args:
            await message.channel.send("addtoken <token> [index 2-20]")
            return True
        new_token = args[0]
        wanted_index = None
        if len(args) > 1:
            number = int(args[1])
            if not 2 <= number <= 20:
                await message.channel.send("index must be 2-20")
                return True
            wanted_index = number
        try:
            use_index = wanted_index or next(i for i in range(2, 21) if i not in MANAGER.bots)
        except StopIteration:
            await message.channel.send("all indexes taken")
            return True
        has_cmds = wanted_index is None
        await message.channel.send(f"-# adding account on index {use_index}...")
        asyncio.create_task(create_bot_instance(new_token, use_index, has_cmds))
        return True

    if command == "removetoken":
        if not args:
            await message.channel.send("removetoken <index>")
            return True
        index = int(args[0])
        if index == 1:
            await message.channel.send("can't remove main account")
            return True
        VIDEO.stop_all(f"{index}:")
        if MANAGER.remove_bot(index):
            await message.channel.send(f"removed index {index}")
        else:
            await message.channel.send(f"no bot on index {index}")
        return True

    if command == "tklist":
        lines = []
        for entry in sorted(MANAGER.bots.values(), key=lambda bot: bot.index):
            user = entry.client.user if entry.client and entry.client.user else "connecting..."
            lines.append(f"`{getattr(user, 'name', None) or user}`")
        await message.channel.send("\n".join(lines) if lines else "no bots")
        return True

    if command in {"nsniper", "sniper", "nitrosniper"}:
        bot.nitro_sniper = True
        await message.channel.send("-# nitro sniper ON for this account")
        return True
    if command in {"stopsniper", "sniperoff"}:
        bot.nitro_sniper = False
        await message.channel.send("-# nitro sniper OFF")
        return True
    if command in {"sniperstatus", "nitrostatus"}:
        lines = [
            f"nitro sniper (index {bot.index}): {'ON' if bot.nitro_sniper else 'OFF'}",
            f"claimed: {bot.nitro_claimed} | missed: {bot.nitro_missed}",
        ]
        lines.extend(list(bot.nitro_log)[:10])
        await message.channel.send("\n".join(lines)[:1900])
        return True

    if command == "snipe":
        sniped = bot.snipe_cache.get(message.channel.id)
        if not sniped:
            await message.channel.send("no deleted messages in cache")
            return True
        from datetime import datetime
        time_str = datetime.fromtimestamp(sniped["timestamp"]).strftime("%H:%M:%S")
        content = sniped["content"] or "(no text)"
        if sniped["attachment"]:
            content += f"\nattachment: {sniped['attachment']}"
        text = f"user id: {sniped['author_id']}\ntime: {time_str}\nmessage: {content}"
        await message.channel.send(text[:1900])
        return True

    if command == "clearsnipe":
        bot.snipe_cache.pop(message.channel.id, None)
        await message.channel.send("snipe cache cleared")
        return True

    return False


async def handle_message(bot: BotInstance, message, client, discord) -> None:
    if not client.user:
        return
    if message.author.id != client.user.id:
        if (message.content and message.content.startswith(CURRENT_PREFIX)
                and WHITELIST.contains(message.author.id)):
            # Whitelisted remote control: run the command on this account, in this chat,
            # even for servers the whitelisted user is not a member of.
            if not message.content[len(CURRENT_PREFIX):].strip():
                await send_help(message, discord)
                return
            fake = RoutedMessage(message.channel, client.user, message.content)
            await handle_message(bot, fake, client, discord)
            return
        if await bot.afkcheck.handle_incoming(message):
            return
        await bot.automation.handle_incoming(message)
        return
    parsed = parse_command(message.content, CURRENT_PREFIX)
    if not parsed:
        if bot.text_modes.active and message.content and not bot.script_messages.sent_by_script(message):
            new_content = transform_message(message.content, bot.text_modes.mock, bot.text_modes.reverse)
            if new_content != message.content:
                with contextlib.suppress(Exception):
                    await message.edit(content=new_content[:2000])
        return
    command, args = parsed

    try:
        
        if bot.index == 1:
            if await handle_multi_account_command(bot, command, args, message, client, discord):
                return

        
        if args and re.fullmatch(r"(?:[2-9]|1\d|20)", args[0]):
            index = int(args[0])
            target = MANAGER.get_bot(index)
            rest = args[1:]
            # A lone number after the command stays a normal argument, so
            # commands like "~delay 7" or "~dice 6" run on this account.
            # Routing to another bot needs at least one argument after the
            # index, e.g. "~delay 2 5" sets a 5s delay on index 2.
            if not rest:
                target = None
            if target is not None and (not target.client or not target.client.user):
                await message.channel.send(f"no bot connected on index {index}")
                return
            if target is not None:
                try:
                    target_channel = target.client.get_channel(message.channel.id)
                    if not target_channel:
                        target_channel = await target.client.fetch_channel(message.channel.id)
                except Exception:
                    await message.channel.send(f"bot on index {index} has no access to this channel")
                    return
                if target.has_commands:
                    routed_content = CURRENT_PREFIX + command + " " + " ".join(shlex.quote(word) for word in rest)
                    fake = RoutedMessage(target_channel, target.client.user, routed_content)
                    await dispatch(target, fake, target.client, discord)
                else:
                    sub_command, sub_args = rest[0].lower(), rest[1:]
                    fake = RoutedMessage(target_channel, target.client.user, "")
                    try:
                        await target.automation.command(sub_command, sub_args, fake)
                        await message.channel.send(f"-# executed on index {index}")
                    except Exception as error:
                        await message.channel.send(f"error on index {index}: {str(error)[:100]}")
                return

        await dispatch(bot, message, client, discord)
    except Exception as error:
        log_command_failure(command, error)


async def resolve_user_id_async(value: str, client, guild=None) -> int:
    """Ca resolve_user_id, dar cu fallback fetch_user: functioneaza si daca te-au
    blocat sau daca userul nu e in cache (fara DM-uri/servere comune cu el).
    Blocul de Discord nu interzice GET /users/<id>, deci fetch merge oricum."""
    with contextlib.suppress(ValueError):
        return resolve_user_id(value, client, guild)
    match = re.fullmatch(r"(?:<@!?)?([0-9]{15,25})>?", value)
    if not match:
        raise ValueError(f"'{value}' not found; use the user ID")
    fetched_id = int(match.group(1))
    with contextlib.suppress(Exception):
        await client.fetch_user(fetched_id)
        return fetched_id
    raise ValueError(f"user {fetched_id} not found")


async def create_bot_instance(token: str, index: int, has_commands: bool) -> BotInstance:
    import discord

    token = normalize_token(token)
    bot = MANAGER.add_bot(token, index, has_commands)
    bot.discord_module = discord
    bot.antitrap = AntiTrap()
    bot.nitro = NitroSniper(bot)

    def build_client():
        """Fresh client + listeners for (re)connects; reusing a closed client breaks logins."""
        client = discord.Client()
        observe_http(client, index)
        bot.client = client
        bot.automation = Automation(client, discord)
        previous_afk = getattr(bot, "afkcheck", None)
        bot.afkcheck = AfkCheck(client, discord)
        if previous_afk is not None and previous_afk.enabled:
            bot.afkcheck.enabled = True
            bot.afkcheck.phrases = list(previous_afk.phrases)
            bot.afkcheck.index = previous_afk.index
            bot.afkcheck.watch = dict(previous_afk.watch)
        bot.presences = PresenceManager(client, discord)
        bot.group_tools = GroupTools(client, discord)
        bot.text_modes = TextModes()
        bot.script_messages = ScriptMessages(discord)

        @client.event
        async def on_ready():
            diagnostic("gateway_ready", index=index, latency_ms=round(client.latency * 1000) if math.isfinite(client.latency) else None)

        @client.event
        async def on_connect():
            diagnostic("gateway_connected", index=index)

        @client.event
        async def on_disconnect():
            diagnostic("gateway_disconnected", index=index)

        @client.event
        async def on_resumed():
            diagnostic("gateway_resumed", index=index)

        @client.event
        async def on_error(event, *args, **kwargs):
            error = sys.exc_info()[1]
            diagnostic("event_failure", error=error, index=index)

        @client.event
        async def on_message(message):
            await bot.nitro.check_message(message)
            if has_commands or index == 1:
                await handle_message(bot, message, client, discord)
            else:
                if message.author.id != client.user.id:
                    if not await bot.afkcheck.handle_incoming(message):
                        await bot.automation.handle_incoming(message)

        @client.event
        async def on_message_delete(message):
            if message.author and client.user and message.author.id != client.user.id and message.content is not None:
                bot.snipe_cache[message.channel.id] = {
                    "author_id": message.author.id,
                    "author_name": str(message.author),
                    "content": message.content or "",
                    "attachment": message.attachments[0].url if message.attachments else None,
                    "timestamp": time.time(),
                }

        @client.event
        async def on_voice_state_update(member, before, after):
            if client.user and member.id == client.user.id:
                import logging
                old_id = getattr(before.channel, "id", None)
                new_id = getattr(after.channel, "id", None)
                logging.getLogger("swag.voice").info("[index %s] Voice channel changed: %s -> %s", index, old_id, new_id)
                if old_id is not None and new_id is None:
                    logging.getLogger("swag.voice").warning("[index %s] Voice connection ended; inspect the gateway close code above.", index)
                    VIDEO.stop_all(f"{index}:")

        @client.event
        async def on_private_channel_create(channel):
            await bot.antitrap.handle(channel, client, discord)

        @client.event
        async def on_group_join(channel, user):
            if client.user and user.id == client.user.id:
                await bot.antitrap.handle(channel, client, discord)

        return client

    attempt = 0
    while MANAGER.bots.get(index) is bot:
        attempt += 1
        client = build_client()
        phase = "login"
        diagnostic("login_begin", index=index, attempt=attempt)
        try:
            # Same startup as Client.start, split solely to identify the failing phase.
            await client.login(token)
            diagnostic("login_success", index=index, attempt=attempt)
            phase = "gateway"
            diagnostic("gateway_begin", index=index, attempt=attempt)
            await client.connect(reconnect=True)
            diagnostic("gateway_returned", index=index, attempt=attempt)
            return bot
        except asyncio.CancelledError:
            diagnostic("cancelled", index=index, phase=phase)
            raise
        except Exception as error:
            diagnostic("startup_failure", error=error, index=index, phase=phase, attempt=attempt)
            if terminal_auth_failure(error, discord):
                diagnostic("authentication_rejected_no_retry", index=index, phase=phase)
                print(login_failure_message(index))
                return bot
            if attempt >= 3:
                diagnostic("retry_limit_reached", index=index, phase=phase)
                return bot
            wait = min(60, 10 * attempt)
            diagnostic("transient_retry_scheduled", index=index, wait_s=wait)
        finally:
            with contextlib.suppress(Exception):
                await client.close()
        await asyncio.sleep(wait)
    return bot


async def main() -> None:
    global DIAGNOSTICS
    DIAGNOSTICS = StartupDiagnostics(ROOT)
    DIAGNOSTICS.environment()
    install_safe_library_logging()
    def loop_error(loop, context):
        diagnostic("async_task_failure", error=context.get("exception"))
    asyncio.get_running_loop().set_exception_handler(loop_error)
    diagnostic("startup_begin")
    try:
        check_discord_installation()
    except SystemExit:
        diagnostic("installation_check_failed")
        raise
    diagnostic("installation_check_success")
    diagnostic("credential_configuration", source=token_source(),
               environment_fallback_present=bool(os.environ.get("DISCORD_TOKEN", "").strip()),
               local_fallback_present=(ROOT / "token.txt").is_file())
    try:
        token = resolve_token()
        if not token and sys.stdin.isatty():
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                token = normalize_token(getpass.getpass("Token Discord (ascuns, nu se salvează): "))
    except (ValueError, EOFError, getpass.GetPassWarning):
        diagnostic("credential_input_rejected")
        raise SystemExit("Nu pot folosi valoarea introdusă. Pune doar tokenul în DISCORD_TOKEN sau token.txt, fără alte texte. Nu îl trimite în chat.") from None
    if not token:
        diagnostic("credential_missing")
        raise SystemExit("Lipsește tokenul. Configurează DISCORD_TOKEN pe hosting sau token.txt lângă main.py. În terminal îl poți introduce la promptul ascuns.")

    try:
        import discord
    except ImportError as error:
        raise SystemExit('Install discord.py-self first: python -m pip install -U "discord.py-self[voice]"') from error

    diagnostic("credential_ready")
    DATA_DIR.mkdir(exist_ok=True)
    ARHIVA_DIR.mkdir(exist_ok=True)
    await create_bot_instance(token, 1, True)
    diagnostic("startup_end")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        # iesire curata: fara traceback-uri de la thread-urile inca active si fara RuntimeWarning
        with contextlib.suppress(Exception):
            sys.stdout.flush()
            sys.stderr.flush()
        os._exit(0)
