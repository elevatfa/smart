#!/usr/bin/env python3
"""SWAG main2.py — full SWAG command set + multi-account support (addtoken).

Install:
    python -m pip install -U "discord.py-self[voice]" Pillow pyfiglet
    pkg install nodejs ffmpeg libopus     # Termux: nodejs is only needed for screenshare/camera
    (the first screenshare/camera run auto-installs the Node packages; or run once in the script folder:
    npm install @dank074/discord-video-stream discord.js-selfbot-v13 axios)
Run:
    export DISCORD_TOKEN=...   (or paste the token in TOKEN below)
    python main2.py
Only commands written by the connected account are accepted.
Main account = index 1. Add more accounts with:  ~addtoken <token> [index 2-20]
Run any command on another account:  ~<command> <index 2-20> <args...>
"""

from __future__ import annotations

import ast
import asyncio
import contextlib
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
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from pathlib import Path

TOKEN = ""
ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
ARHIVA_DIR = ROOT / "arhiva"
STARTED_AT = time.monotonic()
CURRENT_PREFIX = os.environ.get("PREFIX", "~")
PRESENCE_APP_ID = int(os.environ.get("PRESENCE_APP_ID", "1523059091222827078"))
FFMPEG = os.environ.get("FFMPEG_PATH", "ffmpeg")


def resolve_token() -> str:
    """Use the in-script token first, with the environment as a fallback."""
    return TOKEN.strip() or os.environ.get("DISCORD_TOKEN", "").strip()


HELP_SECTIONS = (
    ("presence", (
        "stream <image|none> <text> <time>",
        "playing <image|none> <text> <time>",
        "listening <image|none> <text> <time>",
        "watching <image|none> <text> <time>",
        "stopactivities",
        "game <image|none> <text> <time|off>",
        "activities",
        "stopstream / stopplaying / stoplistening / stopwatching",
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
        "addnotepads (attach .txt) [name]",
        "files / arhiva",
        "namegenerator [1-20] / namegen [1-20]",
        "ascii <text>",
        "say [channel_id] <text>",
        "sreact <message_id> <emoji>",
    )),
    ("vc", (
        "join <channel_id> [file.mp3]",
        "mp3 <file.mp3>",
        "leave",
        "stop",
        "def",
        "undef",
        "mute",
        "unmute",
        "volume <0-200>",
        "camera <on|off> [link]",
        "screenshare <on|off> [link] [channel_id]",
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
        "<command> <index 2-20> <args...>  (run on that account)",
        "nsniper / stopsniper / sniperstatus",
        "snipe / clearsnipe",
        "help",
        "prefix <symbol>",
    )),
    ("magarii", (
        "startchannel <channel_id> [@user ...] <text|name.txt>",
        "stopchannel [channel_id|all]",
        "startrepeat <channel_id> [@user] <text|name.txt>",
        "stoprepeat [channel_id|all]",
        "beef <channel_id> <@user|user_id> <text|name.txt>",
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
        "mock <channel_id> <@user|user_id>",
        "stopmock [channel_id] [user_id]",
        "copymsg <channel_id> <@user|user_id>",
        "stopcopy [channel_id] [user_id]",
        "clearall",
    )),
    ("reply", (
        "reply <channel_id> <@user|user_id> [text|name.txt]",
        "stopreply [channel_id] [user_id]",
        "customreply <channel_id> <@user|user_id> <text|name.txt>",
        "stopcustomreply [channel_id] [user_id]",
        "listcustomreply",
        "replydelay <1-70>",
        "replydelay <channel_id> <user_id> <1-70>",
        "replygap <0-70>",
        "msgreply <channel_id> <message_id> <text>",
        "replypic <channel_id> <message_id> <text>",
        "replytts <channel_id> <message_id> <text>",
        "replyfile <channel_id> <message_id> <name.txt>",
        "copymsgid <channel_id> <message_id>",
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
    lines.extend(("", "made by finesse"))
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


# Mentions, channels, roles, custom emojis, timestamps and links stay untouched.
_PROTECTED = re.compile(r"(<a?:\w+:\d+>|<[@#][!&]?\d+>|<t:\d+(?::\w)?>|https?://\S+)")


def transform_message(text: str, mock: bool, reverse: bool) -> str:
    parts = _PROTECTED.split(text)
    if mock:
        parts = [mock_text(part) if index % 2 == 0 else part for index, part in enumerate(parts)]
    if reverse:
        parts = [part[::-1] if index % 2 == 0 else part for index, part in enumerate(parts)][::-1]
    return "".join(parts)


class TextModes:
    """mock/reverse stay on until turned off and rewrite every message you type."""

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
    """Remember nonces of messages a bot sends so text modes never rewrite them."""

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
    """Google Translate TTS, explicitly authorized by the owner."""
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


def delay_seconds(value: str, minimum: float = 1.0) -> float:
    seconds = float(value)
    if not math.isfinite(seconds) or not minimum <= seconds <= 70:
        raise ValueError(f"delay must be between {minimum:g} and 70 seconds")
    return seconds


def read_notepad(name: str) -> list[str]:
    path = resolve_local_file(name)
    if path.suffix.lower() != ".txt":
        raise ValueError("txt only")
    if path.stat().st_size > 1_000_000:
        raise ValueError("file too large")
    lines = [line.strip()[:1900] for line in path.read_text(encoding="utf-8").splitlines()]
    lines = [line for line in lines if line][:500]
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
    """Group local MP3/TXT files and paginate without truncating filenames."""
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
    """Single-action utilities, importable without Discord or account credentials."""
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
        await message.channel.send("-# audio stopped | silent loop active; leave disconnects from voice")
    elif command in {"addnotepads", "addnotepad"}:
        attachment = next((a for a in message.attachments if a.filename.lower().endswith(".txt")), None)
        if not attachment:
            raise ValueError("attach a .txt file with the command (addnotepads [name])")
        raw = await attachment.read()
        if len(raw) > 1_000_000:
            raise ValueError("file too large")
        text = raw.decode("utf-8", "replace")
        name = args[0] if args else attachment.filename
        name = re.sub(r"[^\w.\- ]", "_", Path(name).name) or attachment.filename
        if not name.lower().endswith(".txt"):
            name += ".txt"
        lines = [line.strip()[:1900] for line in text.splitlines()]
        lines = [line for line in lines if line][:500]
        if not lines:
            raise ValueError("empty notepad")
        (DATA_DIR / name).write_text("\n".join(lines) + "\n", encoding="utf-8")
        await message.channel.send(
            f"-# notepad saved: {name} ({len(lines)} lines) | use it in any command as {name}",
            allowed_mentions=discord.AllowedMentions.none())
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


async def run_manual_command(command, args, message, client, discord) -> bool:
    """One explicit action per owner command; no target listeners or send loops."""
    if not client.user or message.author.id != client.user.id:
        return False
    if command in {"msgreply", "replymsg", "replypic", "replytts", "replyfile", "copymsgid"}:
        if len(args) < 2 or (command != "copymsgid" and len(args) < 3):
            raise ValueError(f"{command} <channel_id> <message_id> [text/file]")
        channel_id = discord_id(args[0], channel=True)
        message_id = discord_id(args[1])
        channel = client.get_channel(channel_id) or await client.fetch_channel(channel_id)
        target = await channel.fetch_message(message_id)
        mentions = discord.AllowedMentions.none()
        if command == "copymsgid":
            if len(args) != 2 or not target.content:
                raise ValueError("copymsgid requires one text message")
            await message.channel.send(target.content[:1900], allowed_mentions=mentions)
            return True
        text = " ".join(args[2:]).strip()
        if not text:
            raise ValueError("missing text/file")
        if command == "replypic":
            await target.reply(file=discord.File(make_pic(text), filename="reply.png"),
                               allowed_mentions=mentions, mention_author=False)
        elif command == "replytts":
            await send_tts_audio(target, args[2:], discord, reply=True)
        elif command == "replyfile":
            path = resolve_local_file(text)
            if path.suffix.lower() != ".txt":
                raise ValueError("txt only")
            if path.stat().st_size > 1_000_000:
                raise ValueError("file too large")
            content = path.read_text(encoding="utf-8")[:1900].strip()
            if not content:
                raise ValueError("empty file")
            await target.reply(content, allowed_mentions=mentions, mention_author=False)
        else:
            if len(text) > 1900:
                raise ValueError("text too long")
            await target.reply(text, allowed_mentions=mentions, mention_author=False)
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
    """Bare numbers are minutes; suffixes s/m/h/d/z accept larger offsets."""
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


class PresenceManager:
    """Keep each activity independent and publish changes atomically."""
    def __init__(self, client, discord):
        self.client = client
        self.discord = discord
        self.activities: dict[str, object] = {}
        self.lock = asyncio.Lock()

    async def start(self, kind: str, args: list[str]) -> None:
        spec = presence_spec(args, time.time())
        assets = None
        if spec["image"]:
            proxied = await self.client.proxy_external_application_assets(PRESENCE_APP_ID, spec["image"])
            if not proxied:
                raise ValueError("Discord could not load this image")
            assets = self.discord.ActivityAssets(large_image=proxied[0], large_text=spec["text"])
        activity_type = {
            "stream": self.discord.ActivityType.streaming,
            "playing": self.discord.ActivityType.playing,
            "listening": self.discord.ActivityType.listening,
            "watching": self.discord.ActivityType.watching,
        }[kind]
        options = {
            "type": activity_type, "name": spec["text"], "details": spec["text"],
            "application_id": PRESENCE_APP_ID, "assets": assets,
            "timestamps": {"start": spec["start"]},
        }
        if kind == "stream":
            options["url"] = os.environ.get("STREAM_URL", "https://www.twitch.tv/discord")
        activity = self.discord.Activity(**options)
        async with self.lock:
            updated = {**self.activities, kind: activity}
            await self.client.change_presence(activities=list(updated.values()))
            self.activities = updated

    async def stop(self, kind: str | None = None) -> None:
        async with self.lock:
            updated = {key: value for key, value in self.activities.items() if kind is not None and key != kind}
            await self.client.change_presence(activities=list(updated.values()))
            self.activities = updated

    async def command(self, command, args, message) -> bool:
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
    """Leave newly received group DMs, never existing groups or own groups."""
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
        await message.channel.send("antitrap " + ("on" if self.enabled else "off"),
                                   allowed_mentions=discord.AllowedMentions.none())
        return True


class GroupTools:
    """Create several group DMs and auto-rename a group from a notepad."""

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


# Node.js go-live/camera helper — same pipeline as index.js (FFmpeg loop + @dank074 streamer).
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


class VideoStreamer:
    """Go-live/camera via the Node.js helper; keys are '<bot_index>:<kind>'."""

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
        """One-time npm install; raises RuntimeError with the exact npm output on failure."""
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
        # Wait for the helper to confirm it is actually streaming, not a fixed 4 s guess.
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
    """Connect/move to a voice channel; retry once cleanly on close code 4006.

    discord.py-self can receive 'Session is no longer valid' (4006) when a
    stale voice state lingers from a previous connect. We drop any dead
    client, disable the library's own retry loop (reconnect=False) and do a
    single controlled retry so the first ~join does not explode with tracebacks.
    """
    channel = client.get_channel(channel_id) or await client.fetch_channel(channel_id)
    if not hasattr(channel, "connect"):
        raise ValueError("not a voice channel")
    voice = next((v for v in client.voice_clients if v.guild.id == channel.guild.id), None)
    if voice:
        if voice.is_connected():
            await voice.move_to(channel)
            return voice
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
    """Fail before joining if mandatory voice encryption dependencies are absent."""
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
        pass  # Terminal diagnostics still work on read-only hosting.
    for handler in handlers:
        handler.setFormatter(formatter)
    for name in ("discord.voice_state", "discord.voice_client", "discord.player", "discord.gateway", "swag.voice"):
        logger = logging.getLogger(name)
        for handler in logger.handlers[:]:
            logger.removeHandler(handler)
        logger.setLevel(logging.INFO)
        logger.propagate = False
        for handler in handlers:
            logger.addHandler(handler)


async def verify_voice_connection(voice) -> None:
    await asyncio.sleep(2.0)
    if not voice.is_connected():
        raise ValueError("Voice disconnected immediately. Check voice-diagnostics.log for the close code; DAVE requires discord.py-self[voice]")


def voice_playback_finished(error) -> None:
    if error:
        import logging
        logging.getLogger("swag.voice").error("Audio playback failed: %s", error)


def play_silent_audio(voice, discord) -> None:
    """Send native 20 ms Opus silence without requiring a local PCM encoder."""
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


def play_looping_audio(voice, source_path: Path, discord, ffmpeg: str, volume: float) -> None:
    """Loop locally in FFmpeg; stopping audio never disconnects the voice client."""
    if source_path.suffix.lower() not in {".mp3", ".ogg", ".wav", ".m4a", ".opus"}:
        raise ValueError("unsupported audio")
    audio = discord.FFmpegPCMAudio(
        str(source_path), executable=ffmpeg,
        before_options="-nostdin -stream_loop -1", options="-vn",
    )
    source = discord.PCMVolumeTransformer(audio, volume=volume)
    voice.stop()
    try:
        voice.play(source, after=voice_playback_finished)
    except Exception:
        source.cleanup()
        raise


async def resolve_profile_user(message, args, client, discord):
    """Resolve explicit IDs before cache, with reply/DM/self defaults."""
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
    """User accounts send attachments/URLs, not bot-only embed payloads."""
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
                    await message.channel.send("-# this user has no image banner", allowed_mentions=discord.AllowedMentions.none())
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
                    await message.channel.send("-# this server has no " + ("icon" if command == "serverav" else "image banner"), allowed_mentions=discord.AllowedMentions.none())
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
        await message.channel.send("-# unknown ID or a profile/server Discord does not make accessible to your account")
    except discord.Forbidden:
        await message.channel.send("-# Discord denied access to the profile/server or sending messages in this channel")
    except discord.HTTPException as error:
        await message.channel.send(f"-# Discord could not complete the request (HTTP {error.status}, code {error.code}); try again")
    return True


class Automation:
    """Owner-controlled channel loops and channel+user reply targets (per bot)."""

    LOOP_KINDS = {"channel", "repeat", "beef", "spiced"}
    TARGET_KINDS = {"reply", "customreply", "mock", "copymsg"}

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
        try:
            while not entry["stopped"] and self.loops.get(key) is entry:
                line = self.next_line(entry).strip()
                if line:
                    mentions = " ".join(f"<@{target}>" for target in entry["targets"])
                    content = f"{mentions}\n{line}" if mentions else line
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
                    except asyncio.CancelledError:
                        raise
                    except Exception as error:
                        print(f"[{kind}] send failed in {channel_id}: {error}")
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

    def parse_stop_target(self, kind: str, args: list[str]) -> tuple[int | None, int | None]:
        if not args or args[0].lower() == "all":
            return None, None
        channel_id = discord_id(args[0], channel=True)
        target_id = user_id(args[1]) if len(args) > 1 else None
        if len(args) > 2:
            raise ValueError(f"stop{kind} [channel_id] [user_id]")
        return channel_id, target_id

    async def handle_incoming(self, message) -> bool:
        if not message.content or not message.content.strip():
            return False
        for kind in ("customreply", "mock", "copymsg", "reply"):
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
                    if target not in targets:
                        targets.append(target)
                except ValueError:
                    rest.append(word)
            if kind in {"beef", "spiced"}:
                if not targets:
                    raise ValueError(f"{command} <channel_id> <user_id> <text|name.txt>")
                targets = targets[:1]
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

        if command in {"reply", "customreply", "mock", "copymsg"}:
            if len(args) < 2:
                raise ValueError(f"{command} <channel_id> <user_id> [text|name.txt]")
            channel_id = discord_id(args[0], channel=True)
            target_id = user_id(args[1])
            await self.channel(channel_id)
            if command in {"reply", "customreply"}:
                default = "reply.txt" if command == "reply" else None
                _, lines, _ = extract_payload(args[2:], default)
            else:
                if len(args) != 2:
                    raise ValueError(f"{command} <channel_id> <user_id>")
                lines = []
            self.add_target(command, channel_id, target_id, lines)
            await self.confirm(message, f"{command} active | channel {channel_id} | user {target_id}")
            return True

        if command in {"stopreply", "stopcustomreply", "stopcustomspam", "stopmock", "stopcopy"}:
            kind = {
                "stopreply": "reply",
                "stopcustomreply": "customreply",
                "stopcustomspam": "customreply",
                "stopmock": "mock",
                "stopcopy": "copymsg",
            }[command]
            channel_id, target_id = self.parse_stop_target(kind, args)
            count = self.stop_targets(kind, channel_id, target_id)
            await self.confirm(message, f"{kind} stopped: {count} targets")
            return True

        if command in {"listcustomreply", "listcustomspam"}:
            lines = [
                f"{kind}: channel {channel_id} | user {target_id}"
                for (kind, channel_id, target_id) in self.targets
                if kind == "customreply"
            ]
            await self.confirm(message, "\n".join(lines) if lines else "no active targets")
            return True

        if command in {"replydelay", "delayreply"}:
            if len(args) == 1:
                self.reply_delay = delay_seconds(args[0])
                await self.confirm(message, f"replydelay global: {self.reply_delay:g}s")
                return True
            if len(args) == 3:
                channel_id = discord_id(args[0], channel=True)
                target_id = user_id(args[1])
                seconds = delay_seconds(args[2])
                key = ("reply", channel_id, target_id)
                if key not in self.targets:
                    raise ValueError("reply target is not active")
                self.targets[key]["delay"] = seconds
                await self.confirm(message, f"replydelay {seconds:g}s | channel {channel_id} | user {target_id}")
                return True
            raise ValueError("replydelay <1-70> or replydelay <channel_id> <user_id> <1-70>")

        if command == "replygap":
            self.reply_gap = delay_seconds(args[0] if args else "", 0)
            await self.confirm(message, f"replygap: {self.reply_gap:g}s")
            return True

        if command == "clearall":
            loops = await self.stop_all_loops()
            targets = len(self.targets)
            self.targets.clear()
            await self.confirm(message, f"cleared: {loops} loops, {targets} targets")
            return True

        return False


class NitroSniper:
    """Auto-claim Discord nitro gifts seen by this account."""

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


class BotInstance:
    """A connected Discord account (main = index 1, added via addtoken = 2-20)."""

    def __init__(self, token: str, index: int, has_commands: bool):
        self.token = token
        self.index = index
        self.has_commands = has_commands
        self.client = None
        self.automation: Automation | None = None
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
    """Manage multiple bot instances with indexed command routing."""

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
    """Minimal message stand-in used to run a command on another account."""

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


def flags_for(bot: BotInstance, guild) -> dict[str, bool]:
    flags = bot.voice_flags.get(guild.id)
    if flags is None:
        state = getattr(guild.me, "voice", None) if guild.me else None
        flags = {
            "mute": bool(getattr(state, "self_mute", False)),
            "deaf": bool(getattr(state, "self_deaf", False)),
            "video": bool(getattr(state, "self_video", False)),
            "stream": False,
        }
        bot.voice_flags[guild.id] = flags
    return flags


async def push_voice_state(bot: BotInstance, voice, **changes: bool) -> dict[str, bool]:
    flags = flags_for(bot, voice.guild)
    flags.update(changes)
    await voice.guild.change_voice_state(
        channel=voice.channel,
        self_mute=flags["mute"],
        self_deaf=flags["deaf"],
        self_video=flags["video"],
    )
    return flags


def stream_key(bot: BotInstance, voice) -> str:
    return f"guild:{voice.guild.id}:{voice.channel.id}:{bot.client.user.id}"


async def set_screenshare(bot: BotInstance, voice, enabled: bool) -> None:
    flags = flags_for(bot, voice.guild)
    client = bot.client
    if enabled:
        await client.ws.send_as_json({"op": 18, "d": {
            "type": "guild",
            "guild_id": str(voice.guild.id),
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


async def play_file(bot: BotInstance, voice, name: str) -> None:
    source_path = resolve_local_file(name)
    play_looping_audio(voice, source_path, bot.discord_module, FFMPEG, bot.volume)


async def dispatch(bot: BotInstance, message, client, discord) -> None:
    """Full SWAG command dispatch for one account (message must be authored by that account)."""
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
        if await bot.automation.command(command, args, message):
            return
        if await run_manual_command(command, args, message, client, discord):
            return
        if await run_extra_command(command, args, message, client, discord, current_voice(client, message.guild)):
            return
        if command in {"help", "list", "cmds"}:
            for page in help_pages(CURRENT_PREFIX, " ".join(args) if args else None):
                await message.channel.send(page, allowed_mentions=discord.AllowedMentions.none())
            return

        if command == "prefix":
            if not args or len(args[0]) > 3 or args[0].isspace():
                await message.channel.send(f"usage: {CURRENT_PREFIX}prefix <symbol>")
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

        if command in {"join", "voice", "vm", "vocal"}:
            ensure_voice_support(discord)
            raw_channel = args[0] if args else ""
            if not re.search(r"\d", raw_channel):
                raise ValueError("join <channel_id> [file.mp3]")
            channel_id = int(re.sub(r"\D", "", raw_channel))
            voice = await connect_voice_channel(client, discord, channel_id)
            with contextlib.suppress(Exception):
                await set_screenshare(bot, voice, False)
            bot.voice_flags.pop(voice.guild.id, None)
            if len(args) > 1:
                await play_file(bot, voice, args[1])
            else:
                play_silent_audio(voice, discord)
            await verify_voice_connection(voice)
            await message.channel.send(
                "-# connected to voice" + (" | audio in loop" if len(args) > 1 else " | silent loop active"),
                allowed_mentions=discord.AllowedMentions.none())
            return
        if command == "mp3":
            voice = current_voice(client, message.guild)
            if not voice:
                raise ValueError("join voice first")
            await play_file(bot, voice, args[0] if args else "")
            await message.channel.send("-# audio looping | stop switches to silence, leave disconnects from voice",
                                       allowed_mentions=discord.AllowedMentions.none())
            return
        if command == "leave":
            VIDEO.stop_all(f"{bot.index}:")
            voice = current_voice(client, message.guild)
            if voice:
                with contextlib.suppress(Exception):
                    await set_screenshare(bot, voice, False)
                voice.stop()
                await voice.disconnect()
                bot.voice_flags.pop(voice.guild.id, None)
            await message.channel.send("-# disconnected from voice" if voice else "-# not connected to voice",
                                       allowed_mentions=discord.AllowedMentions.none())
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
            sub = (args[0] if args else "").lower()
            if sub == "off":
                stopped = VIDEO.stop(f"{bot.index}:{kind}")
                await message.channel.send(f"-# {kind} off" if stopped else f"-# {kind} wasn't running",
                                           allowed_mentions=discord.AllowedMentions.none())
                return
            if sub != "on":
                raise ValueError(f"{kind} <on|off> [link]" + ("" if kind == "camera" else " [channel_id]"))
            link = args[1] if len(args) > 1 and args[1].lower() not in {"on", "off"} else ""
            if link and not re.fullmatch(r"https?://\S+", link):
                raise ValueError("link must be an http/https URL (image or video)")
            channel_id = 0
            if len(args) > 2 and re.search(r"\d", args[2]):
                channel_id = int(re.sub(r"\D", "", args[2]))
            voice = current_voice(client, message.guild)
            if not voice and channel_id:
                ensure_voice_support(discord)
                voice = await connect_voice_channel(client, discord, channel_id)
            if not voice and message.guild is not None and getattr(message.guild, "me", None):
                # Join the voice channel this account is already sitting in on Discord.
                native_channel = getattr(getattr(message.guild.me, "voice", None), "channel", None)
                if native_channel is not None:
                    ensure_voice_support(discord)
                    voice = await connect_voice_channel(client, discord, native_channel.id)
            if not voice:
                voice = current_voice(client)
            if not voice:
                raise ValueError("join voice first, be in a voice channel, or give channel_id")
            note = await VIDEO.start(f"{bot.index}:{kind}", bot.token, voice.guild.id, voice.channel.id, link, FFMPEG)
            await message.channel.send(f"-# {kind} on | {note}",
                                       allowed_mentions=discord.AllowedMentions.none())
            return
        if command == "vcstate":
            voice = current_voice(client, message.guild)
            if not voice:
                raise ValueError("not in voice")
            flags = flags_for(bot, voice.guild)
            status_parts = [f"{name}: {'on' if flags[key] else 'off'}" for name, key in (
                ("mute", "mute"), ("deaf", "deaf"))]
            for stream_kind in ("screenshare", "camera"):
                status_parts.append(f"{stream_kind}: {'on' if VIDEO.is_active(f'{bot.index}:{stream_kind}') else 'off'}")
            await message.channel.send("-# " + " | ".join(status_parts),
                                       allowed_mentions=discord.AllowedMentions.none())
            return
        if command in {"volume", "vol"}:
            value = int(args[0] if args else "")
            if not 0 <= value <= 200:
                raise ValueError("volume range")
            bot.volume = value / 100
            voice = current_voice(client, message.guild)
            if voice and isinstance(voice.source, discord.PCMVolumeTransformer):
                voice.source.volume = bot.volume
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
        if command in {"join", "voice", "vm", "vocal", "mp3", "stop", "leave"}:
            import logging
            logging.getLogger("swag.voice").error("Command %s failed: %s: %s", command, type(error).__name__, error)
        try:
            detail = str(error)[:400] if isinstance(error, (ValueError, FileNotFoundError, RuntimeError, OSError)) else "operation failed; check access and permissions"
            await message.channel.send(f"error: {command} — {detail}", allowed_mentions=discord.AllowedMentions.none())
        except Exception:
            pass


async def handle_multi_account_command(bot: BotInstance, command: str, args: list[str], message, client, discord) -> bool:
    """addtoken / removetoken / tokens / nsniper / snipe — main account (index 1) only."""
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
    """on_message entry point for one account."""
    if not client.user:
        return
    if message.author.id != client.user.id:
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
        # Multi-account management + sniper + snipe: main account only.
        if bot.index == 1:
            if await handle_multi_account_command(bot, command, args, message, client, discord):
                return

        # Indexed routing: '<command> <index 2-20> <args...>' runs on that account.
        if args and re.fullmatch(r"(?:[2-9]|1\d|20)", args[0]):
            index = int(args[0])
            target = MANAGER.get_bot(index)
            if not target or not target.client or not target.client.user:
                await message.channel.send(f"no bot connected on index {index}")
                return
            rest = args[1:]
            if not rest:
                await message.channel.send(f"usage: {CURRENT_PREFIX}{command} {index} <args...>")
                return
            try:
                target_channel = target.client.get_channel(message.channel.id)
                if not target_channel:
                    target_channel = await target.client.fetch_channel(message.channel.id)
            except Exception:
                await message.channel.send(f"bot on index {index} has no access to this channel")
                return
            if target.has_commands:
                routed_content = CURRENT_PREFIX + command
                if rest:
                    routed_content += " " + " ".join(shlex.quote(word) for word in rest)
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
        try:
            await message.channel.send(f"error: {command} — {str(error)[:300]}",
                                       allowed_mentions=discord.AllowedMentions.none())
        except Exception:
            pass


async def create_bot_instance(token: str, index: int, has_commands: bool) -> BotInstance:
    """Create and start one account (main = 1, added via addtoken = 2-20)."""
    import discord

    bot = MANAGER.add_bot(token, index, has_commands)
    client = discord.Client()
    bot.client = client
    bot.discord_module = discord
    bot.automation = Automation(client, discord)
    bot.presences = PresenceManager(client, discord)
    bot.group_tools = GroupTools(client, discord)
    bot.antitrap = AntiTrap()
    bot.text_modes = TextModes()
    bot.script_messages = ScriptMessages(discord)
    bot.nitro = NitroSniper(bot)

    @client.event
    async def on_ready():
        print(f"[index {index}] connected as {client.user}")

    @client.event
    async def on_message(message):
        await bot.nitro.check_message(message)
        if has_commands or index == 1:
            await handle_message(bot, message, client, discord)
        else:
            if message.author.id != client.user.id:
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

    if index == 1:
        try:
            await client.start(token)
        except Exception as error:
            print(f"[index 1] login failed: {error}")
            raise
    else:
        try:
            await client.start(token)
        except Exception as error:
            print(f"[index {index}] login failed: {error}")
            MANAGER.bots.pop(index, None)
    return bot


async def main() -> None:
    token = resolve_token()
    if not token:
        raise SystemExit('Set DISCORD_TOKEN in your hosting environment (or paste it in TOKEN)')

    try:
        import discord
    except ImportError as error:
        raise SystemExit('Install discord.py-self first: python -m pip install -U "discord.py-self[voice]"') from error

    configure_voice_logging()
    DATA_DIR.mkdir(exist_ok=True)
    ARHIVA_DIR.mkdir(exist_ok=True)
    await create_bot_instance(token, 1, True)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
