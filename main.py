#!/usr/bin/env python3
"""SWAG — Python owner-only Discord command script.

Install on Termux/hosting:
    python -m pip install -U "discord.py-self[voice]" Pillow pyfiglet
    pkg install ffmpeg libopus         # Termux, for file playback
    # The [voice] extra installs PyNaCl and DAVE support (davey).
    # Restart the script after installing/upgrading these packages.

Run:
    Set DISCORD_TOKEN in the environment, then run:
    python swag.py

Alternative: set DISCORD_TOKEN in the environment.
Optional: PREFIX, FFMPEG_PATH, PIC_FONT.
Only commands written by the connected account are accepted.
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
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

# Paste your Discord token between the quotes. Keep this file private.
TOKEN = "NzUzMzcxODgwMjk1MjM1NzM2.GhPvpf.mLSwHfmTvulrtIjIHfof6tsaSP0-asWKazzMrs"

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
ARHIVA_DIR = ROOT / "arhiva"


def resolve_token() -> str:
    """Use the in-script token first, with the environment as a fallback."""
    return TOKEN.strip() or os.environ.get("DISCORD_TOKEN", "").strip()
STARTED_AT = time.monotonic()
CURRENT_PREFIX = os.environ.get("PREFIX", "~")
PRESENCE_APP_ID = int(os.environ.get("PRESENCE_APP_ID", "1523059091222827078"))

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
        "camera <on|off>",
        "screenshare <on|off>",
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
    # split() with one capture group: even indexes are plain text, odd are protected tokens.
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
    """Remember nonces of messages this script sends so text modes never rewrite them."""

    def __init__(self, discord):
        from collections import deque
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

 """Python port of a bot token-management command handler.

This is a 1:1 translation of the JavaScript ``addtoken`` / ``removetoken``
blocks (part of a larger async message handler) into Python / asyncio.

Behaviour kept identical to the original:

* ``addtoken <token> [index 2-20]``
* ``removetoken [token or last 6 characters]``
* index 1 is reserved for the main hosted account
* explicitly requested indexes start the bot without command access
* automatically assigned indexes get full command access
* errors while creating / destroying a bot never propagate to the caller
"""
from __future__ import annotations

import inspect
import math
import re
import sys
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional

__all__ = [
    'MIN_INDEX',
    'MAX_INDEX',
    'js_parse_int',
    'safe_send',
    'BotUser',
    'BotClient',
    'IndexSlot',
    'TokenCommandHandler',
]

# index 1 is the main hosted account, therefore 2..20 are available for extra bots
MIN_INDEX = 2
MAX_INDEX = 20

_JS_INT_RE = re.compile(r'[+-]?[0-9]+')

# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #
def js_parse_int(value: Any, radix: int = 10) -> Optional[int]:
    """Mimic ``parseInt(value, radix)`` from JavaScript.

    Returns ``None`` where JavaScript would return ``NaN`` (i.e. the call
    is falsy / fails the ``n >= 2 && n <= 20`` check).
    """
    if value is None:
        return None
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value) if math.isfinite(value) else None

    text = str(value).lstrip()
    match = _JS_INT_RE.match(text)
    if not match:
        return None
    try:
        return int(match.group(0), radix)
    except ValueError:
        return None

async def safe_send(channel: Any, text: str) -> None:
    """Send ``text`` to ``channel``, swallowing every error (JS: ``safeSend``)."""
    if channel is None:
        return

    send = getattr(channel, 'send', None)
    if send is None:
        return

    try:
        result = send(text)
        if inspect.isawaitable(result):
            await result
    except Exception:
        # a broken channel must never break the command handler
        pass

# --------------------------------------------------------------------------- #
# minimal bot client model
# --------------------------------------------------------------------------- #
@dataclass
class BotUser:
    """Stand-in for ``client.user`` (only ``tag`` is used by the handler)."""

    tag: str = 'unknown'

class BotClient:
    """Minimal representation of a logged-in bot account (discord.js ``Client``)."""

    def __init__(
        self,
        token: str,
        index: int,
        commands: bool = False,
        tag: Optional[str] = None,
    ) -> None:
        self.token = token
        self.index = index
        self.commands = commands
        self.user = BotUser(tag if tag is not None else f'bot{index}#0000')
        self.destroyed = False
        self.fail_destroy = False

    async def destroy(self) -> None:
        """Log the bot out (JS: ``await bc?.destroy()``)."""
        if self.fail_destroy:
            raise RuntimeError('destroy failed')
        self.destroyed = True

@dataclass
class IndexSlot:
    """Entry of the ``botIndexes`` map: which token owns which index."""

    index: int
    token: str
    commands: bool = False

# --------------------------------------------------------------------------- #
# command handler
# --------------------------------------------------------------------------- #
class TokenCommandHandler:
    """Holds the token state and executes the ``addtoken`` / ``removetoken`` commands."""

    def __init__(
        self,
        token: str,
        store: Any = None,
        create_bot: Any = None,
    ) -> None:
        # TOKEN -> the main hosted account
        self.TOKEN: str = token

        # activeBots: Map<token, bot client>
        self.active_bots: Dict[str, BotClient] = {}

        # botIndexes: Map<index, IndexSlot>
        self.bot_indexes: Dict[int, IndexSlot] = {}

        # optional persistence layer (rememberToken / forgetToken)
        self.store = store

        # optional factory override
        self._create_bot_factory = create_bot

    # ------------------------------------------------------------------ #
    # pluggable infrastructure
    # ------------------------------------------------------------------ #
    def create_bot(self, token: str, index: int, commands: bool = False) -> BotClient:
        """JS: ``createBot(newToken, { index: useIndex, commands: withCommands })``."""
        if self._create_bot_factory is not None:
            bot = self._create_bot_factory(token=token, index=index, commands=commands)
            self.active_bots[token] = bot
            self.bot_indexes[index] = IndexSlot(index=index, token=token, commands=commands)
            return bot

        if index in self.bot_indexes:
            raise ValueError(f'indexul {index} is already in use')

        bot = BotClient(token=token, index=index, commands=commands)
        self.active_bots[token] = bot
        self.bot_indexes[index] = IndexSlot(index=index, token=token, commands=commands)
        return bot

    def remember_token(self, token: str, index: int, commands: bool) -> None:
        """JS: ``rememberToken(newToken, useIndex, withCommands)``."""
        remember = getattr(self.store, 'remember', None)
        if callable(remember):
            remember(token, index, commands)

    def forget_token(self, token: str) -> None:
        """JS: ``forgetToken(foundToken)``."""
        forget = getattr(self.store, 'forget', None)
        if callable(forget):
            forget(token)

    def next_free_index(self) -> Optional[int]:
        """JS: ``nextFreeIndex()`` -- first unused index in 2..20, else ``None``."""
        for index in range(MIN_INDEX, MAX_INDEX + 1):
            if index not in self.bot_indexes:
                return index
        return None

    # ------------------------------------------------------------------ #
    # dispatcher
    # ------------------------------------------------------------------ #
    async def handle(self, cmd: str, args: List[str], ctx: Any) -> None:
        """Dispatch a single command, exactly like the original handler."""
        if cmd == 'addtoken':
            await self._cmd_addtoken(args, ctx)
            return
        if cmd == 'removetoken':
            await self._cmd_removetoken(args, ctx)
            return

    # ------------------------------------------------------------------ #
    # addtoken
    # ------------------------------------------------------------------ #
    async def _cmd_addtoken(self, args: List[str], ctx: Any) -> None:
        if not args:
            await safe_send(ctx.channel, 'addtoken <token> [index 2-20]')
            return

        new_token = args[0].strip()
        if new_token == self.TOKEN or new_token in self.active_bots:
            await safe_send(ctx.channel, 'this token is already active')
            return

        wanted: Optional[int] = None
        if len(args) > 1:
            n = js_parse_int(args[1], 10)
            if n is None or not (MIN_INDEX <= n <= MAX_INDEX):
                await safe_send(
                    ctx.channel,
                    'invalid index (2-20). index 1 is the main hosted account',
                )
                return
            if n in self.bot_indexes:
                await safe_send(ctx.channel, 'indexul ' + str(n) + ' is already in use')
                return
            wanted = n

        # JS: const useIndex = wanted || nextFreeIndex();
        use_index = wanted if wanted else self.next_free_index()
        if not use_index:
            await safe_send(ctx.channel, 'all indexes (2-20) are taken')
            return

        # JS: const withCommands = wanted === null;
        with_commands = wanted is None

        try:
            self.create_bot(new_token, index=use_index, commands=with_commands)
            self.remember_token(new_token, use_index, with_commands)
            await safe_send(
                ctx.channel,
                'account added to index ' + str(use_index) + ' with full access to commands'
                if with_commands
                else 'account added to index '
                + str(use_index)
                + ' â€” without access to commands. start it from here: <command> '
                + str(use_index)
                + ' <argumente> (ex: reply '
                + str(use_index)
                + ' <user_id>)',
            )
        except Exception as err:  # noqa: BLE001 - mirrors the original catch-all
            print('[addtoken]', str(err), file=sys.stderr)
            await safe_send(ctx.channel, 'error on add: ' + str(err)[:80])
        return

    # ------------------------------------------------------------------ #
    # removetoken
    # ------------------------------------------------------------------ #
    async def _cmd_removetoken(self, args: List[str], ctx: Any) -> None:
        if not args:
            await safe_send(ctx.channel, 'removetoken [token or last 6 characters]')
            return

        query = args[0].strip()
        if query == self.TOKEN or self.TOKEN.endswith(query):
            await safe_send(ctx.channel, "you can't delete the main account")
            return

        found_token: Optional[str] = None
        for tok in list(self.active_bots.keys()):
            if tok == query or tok.endswith(query):
                found_token = tok
                break

        if not found_token:
            await safe_send(ctx.channel, 'token was not found')
            return

        bc = self.active_bots.get(found_token)
        # JS: const tag = bc?.user?.tag || 'unknown';
        tag = 'unknown'
        if bc is not None and getattr(bc, 'user', None) is not None:
            tag = getattr(bc.user, 'tag', None) or 'unknown'

        try:
            if bc is not None:
                await bc.destroy()
        except Exception:  # noqa: BLE001 - mirrors the empty ``catch {}`` block
            pass

        del self.active_bots[found_token]

        removed_index: Optional[int] = None
        for index, slot in list(self.bot_indexes.items()):
            if slot.token == found_token:
                removed_index = index
                del self.bot_indexes[index]

        self.forget_token(found_token)

        await safe_send(
            ctx.channel,
            f'account {tag} disconnected'
            + (f' (index {removed_index} freed)' if removed_index else ''),
        )
        return 
Nitro/gift sniper control commands â€” Python conversion of the JS handler.

The original JavaScript snippet handled four command groups inside a larger
message handler:

    nsniper | nitrosniper | sniper | giftsniper      -> enable
    stopsniper | stopnsniper | stopnitrosniper |
        sniperoff                                    -> disable
    sniperstatus | nitrostatus                       -> status report

The JS relied on two things from the surrounding code:

    * ``giftSniper``  - a shared state object with ``on``, ``claimed``,
      ``missed`` and ``log`` fields.
    * ``safeSend(channel, text)`` - an async helper that sends a message and
      swallows send failures (it never throws at the caller).

This module re-implements that logic faithfully, keeping the same command
aliases, the same message strings and the same 1900 character truncation.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any, List, Optional, Sequence

# Same literals as the JS original.
MAX_MESSAGE_LENGTH = 1900
MAX_LOG_LINES = 10

@dataclass
class GiftSniper:
    """Mutable state mirroring the JS ``giftSniper`` object."""

    on: bool = False
    claimed: int = 0
    missed: int = 0
    log: List[Any] = field(default_factory=list)

    def push_log(self, entry: str) -> None:
        """Convenience helper: prepend a log entry (newest first, like JS ``unshift``)."""
        self.log.insert(0, entry)

async def safe_send(channel: Any, text: str) -> Any:
    """Async equivalent of the JS ``safeSend`` helper.

    Sends ``text`` to ``channel`` if the channel exposes one of the usual send
    methods (``send`` coroutine, or a plain callable) and never propagates an
    exception to the caller -- exactly like the JS version, whose only contract
    here is "try to send, ignore failures".

    Returns the send result on success, otherwise ``None``.
    """
    if channel is None:
        return None

    try:
        sender = getattr(channel, "send", None)
        if sender is None:
            return None
        result = sender(text)
        if asyncio.iscoroutine(result) or isinstance(result, asyncio.Future):
            return await result
        return result
    except Exception:
        # Swallow, mirroring safeSend's catch-all behaviour.
        return None

async def handle_command(
    cmd: Optional[str],
    ctx: Any,
    gift_sniper: GiftSniper,
    channel: Optional[Any] = None,
) -> bool:
    """Handle the sniper commands.

    Parameters
    ----------
    cmd:
        The already-normalised command string (as in the JS original, where
        ``cmd`` is compared with ``===`` against the aliases).
    ctx:
        Command context; the message channel is read from ``ctx.channel``
        unless ``channel`` is passed explicitly.
    gift_sniper:
        The shared sniper state object.
    channel:
        Optional explicit channel override.

    Returns ``True`` when the command was recognised and handled, ``False``
    otherwise (so the caller can fall through to its other handlers).
    """
    target_channel = channel if channel is not None else getattr(ctx, "channel", None)

    # --- enable -----------------------------------------------------------
    if cmd in ("nsniper", "nitrosniper", "sniper", "giftsniper"):
        gift_sniper.on = True
        await safe_send(
            target_channel,
            "nitro sniper enabled (nitro + decorations + any gift link)",
        )
        return True

    # --- disable ----------------------------------------------------------
    if cmd in (
        "stopsniper",
        "stopnsniper",
        "stopnitrosniper",
        "sniperoff",
    ):
        gift_sniper.on = False
        await safe_send(target_channel, "nitro sniper disabled")
        return True

    # --- status -----------------------------------------------------------
    if cmd in ("sniperstatus", "nitrostatus"):
        lines: List[str] = [
            "nitro sniper: " + ("on" if gift_sniper.on else "off"),
            "luate: " + str(gift_sniper.claimed) + " | ratate: " + str(gift_sniper.missed),
        ]
        # JS: ...giftSniper.log.slice(0, 10).map((l) => '' + l)
        lines.extend(str(entry) for entry in gift_sniper.log[:MAX_LOG_LINES])
        await safe_send(target_channel, "\n".join(lines)[:MAX_MESSAGE_LENGTH])
        return True

    return False

class SniperCommands:
    """Small dispatcher so the module can be used standalone.

    Usage::

        bot = SniperCommands(GiftSniper())
        await bot.dispatch("nsniper", ctx)
    """

    ENABLE = ("nsniper", "nitrosniper", "sniper", "giftsniper")
    DISABLE = ("stopsniper", "stopnsniper", "stopnitrosniper", "sniperoff")
    STATUS = ("sniperstatus", "nitrostatus")

    def __init__(self, gift_sniper: Optional[GiftSniper] = None) -> None:
        self.gift_sniper = gift_sniper if gift_sniper is not None else GiftSniper()

    async def dispatch(self, cmd: Optional[str], ctx: Any, channel: Optional[Any] = None) -> bool:
        return await handle_command(cmd, ctx, self.gift_sniper, channel)

    # Aliases matching the JS names for convenience.
    async def handle(self, cmd: Optional[str], ctx: Any) -> bool:
        return await self.dispatch(cmd, ctx)

class SimpleContext:
    """Tiny stand-in for the JS ``ctx`` object."""

    def __init__(self, channel: Any = None) -> None:
        self.channel = channel

class RecordingChannel:
    """Channel stub that records what ``safe_send`` would have sent."""

    def __init__(self, fail: bool = False) -> None:
        self.messages: List[str] = []
        self.fail = fail

    async def send(self, text: str) -> str:  # noqa: D401 - async send
        if self.fail:
            raise RuntimeError("send failed")
        self.messages.append(text)
        return text

async def _self_test() -> None:
    ch = RecordingChannel()
    ctx = SimpleContext(ch)
    bot = SniperCommands(GiftSniper(claimed=3, missed=1, log=["gift A", "gift B"]))

    assert await bot.dispatch("nsniper", ctx) is True
    assert await bot.dispatch("nitrosniper", ctx) is True
    assert await bot.dispatch("sniper", ctx) is True
    assert await bot.dispatch("giftsniper", ctx) is True
    assert await bot.dispatch("sniperstatus", ctx) is True
    assert await bot.dispatch("nitrostatus", ctx) is True
    assert await bot.dispatch("stopsniper", ctx) is True
    assert await bot.dispatch("stopnsniper", ctx) is True
    assert await bot.dispatch("stopnitrosniper", ctx) is True
    assert await bot.dispatch("sniperoff", ctx) is True
    assert await bot.dispatch("unknown", ctx) is False

    # safeSend must never raise, even when the channel blows up.
    broken = RecordingChannel(fail=True)
    assert await safe_send(broken, "x") is None
    assert await safe_send(None, "x") is None

    assert bot.gift_sniper.on is False
    for m in ch.messages:
        print(m)

if __name__ == "__main__":
    asyncio.run(_self_test()) 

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
    # Keep even black/dark text visible, without ignoring the requested color.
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
                # Prevent filenames from injecting headings/new lines into Discord.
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
        # Local rendering only: the supplied text is not sent to outside services.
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
        # One ordinary reaction; no history scan, mass reactions or Nitro bypass.
        await target.add_reaction(args[1])
    elif command in {"files", "arhiva"}:
        for page in list_local_files_pages():
            await message.channel.send(page, allowed_mentions=discord.AllowedMentions.none())
    elif command == "stop":
        if not voice:
            raise ValueError("join voice first")
        play_silent_audio(voice, discord)
        await message.channel.send("-# audio stopped | silent loop active; leave disconnects from voice")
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
            await target.reply(text,
                               allowed_mentions=mentions, mention_author=False)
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


class Automation:
    """Owner-controlled channel loops and channel+user reply targets."""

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
        # The same priority as index.js: customreply, mock, copymsg, then notepad reply.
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
            kind = command[4:] if command.startswith("stop") else command
            if kind == "channel" and command == "stopchannel":
                kind = "channel"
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
            if kind_needs_payload := command in {"reply", "customreply"}:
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
            # Discord's documented client proxy turns external URLs into assets.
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
    # Do not announce success while the gateway is still closing the connection.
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
            # The same silent Opus frame used by Discord AudioPlayer.
            # Never return b"": AudioPlayer treats that as end-of-stream.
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
        # A public CDN link still works when attachments are forbidden/too large.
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
        # Discord exposes previews only for servers where previews are allowed.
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


async def main() -> None:
    token = resolve_token()
    if not token:
        raise SystemExit('Set DISCORD_TOKEN in your hosting environment')

    try:
        import discord
    except ImportError as error:
        raise SystemExit("Install discord.py-self first") from error

    configure_voice_logging()
    DATA_DIR.mkdir(exist_ok=True)
    ARHIVA_DIR.mkdir(exist_ok=True)
    client = discord.Client()
    antitrap = AntiTrap()
    automation = Automation(client, discord)
    presences = PresenceManager(client, discord)
    group_tools = GroupTools(client, discord)

    text_modes = TextModes()
    script_messages = ScriptMessages(discord)
    # Per-server voice flags so mute, deafen, camera and screenshare never reset each other.
    voice_flags: dict[int, dict[str, bool]] = {}

    @client.event
    async def on_voice_state_update(member, before, after):
        if client.user and member.id == client.user.id:
            import logging
            old_id = getattr(before.channel, "id", None)
            new_id = getattr(after.channel, "id", None)
            logging.getLogger("swag.voice").info("Voice channel changed: %s -> %s", old_id, new_id)
            if old_id is not None and new_id is None:
                logging.getLogger("swag.voice").warning("Voice connection ended; inspect the gateway close code above. No forced rejoin after a server disconnect.")

    @client.event
    async def on_private_channel_create(channel):
        await antitrap.handle(channel, client, discord)

    @client.event
    async def on_group_join(channel, user):
        if client.user and user.id == client.user.id:
            await antitrap.handle(channel, client, discord)
    ffmpeg = os.environ.get("FFMPEG_PATH", "ffmpeg")
    volume = 1.0

    def current_voice(guild=None):
        if guild is not None:
            return next((voice for voice in client.voice_clients if voice.guild.id == guild.id), None)
        return client.voice_clients[0] if client.voice_clients else None

    def flags_for(guild) -> dict[str, bool]:
        flags = voice_flags.get(guild.id)
        if flags is None:
            state = getattr(guild.me, "voice", None) if guild.me else None
            flags = {
                "mute": bool(getattr(state, "self_mute", False)),
                "deaf": bool(getattr(state, "self_deaf", False)),
                "video": bool(getattr(state, "self_video", False)),
                "stream": False,
            }
            voice_flags[guild.id] = flags
        return flags

    async def push_voice_state(voice, **changes: bool) -> dict[str, bool]:
        flags = flags_for(voice.guild)
        flags.update(changes)
        await voice.guild.change_voice_state(
            channel=voice.channel,
            self_mute=flags["mute"],
            self_deaf=flags["deaf"],
            self_video=flags["video"],
        )
        return flags

    def stream_key(voice) -> str:
        return f"guild:{voice.guild.id}:{voice.channel.id}:{client.user.id}"

    async def set_screenshare(voice, enabled: bool) -> None:
        flags = flags_for(voice.guild)
        if enabled:
            await client.ws.send_as_json({"op": 18, "d": {
                "type": "guild",
                "guild_id": str(voice.guild.id),
                "channel_id": str(voice.channel.id),
                "preferred_region": None,
            }})
        elif flags["stream"]:
            await client.ws.send_as_json({"op": 19, "d": {"stream_key": stream_key(voice)}})
        flags["stream"] = enabled

    def on_off(command: str, args: list[str], current: bool) -> bool:
        if len(args) > 1 or (args and args[0].lower() not in {"on", "off"}):
            raise ValueError(f"{command} <on|off>")
        return (args[0].lower() == "on") if args else not current

    async def play_file(voice, name: str) -> None:
        source_path = resolve_local_file(name)
        play_looping_audio(voice, source_path, discord, ffmpeg, volume)

    @client.event
    async def on_message(message) -> None:
        global CURRENT_PREFIX
        nonlocal volume
        if not client.user:
            return
        if message.author.id != client.user.id:
            await automation.handle_incoming(message)
            return
        parsed = parse_command(message.content, CURRENT_PREFIX)
        if not parsed:
            if (text_modes.active and message.content
                    and not script_messages.sent_by_script(message)):
                new_content = transform_message(message.content, text_modes.mock, text_modes.reverse)
                if new_content != message.content:
                    with contextlib.suppress(Exception):
                        await message.edit(content=new_content[:2000])
            return
        command, args = parsed
        try:
            if command in {"mock", "reverse"} and (not args or (len(args) == 1 and args[0].lower() in {"on", "off"})):
                value = text_modes.toggle(command, args)
                await message.channel.send(f"-# {command} {'on' if value else 'off'}",
                                           allowed_mentions=discord.AllowedMentions.none())
                return
            if command == "modes":
                await message.channel.send(f"-# {text_modes.describe()}",
                                           allowed_mentions=discord.AllowedMentions.none())
                return
            if command in {"antitrap", "antigc"}:
                await antitrap.command(args, message, client, discord)
                return
            if await presences.command(command, args, message):
                return
            if await group_tools.command(command, args, message):
                return
            if await automation.command(command, args, message):
                return
            if await run_manual_command(command, args, message, client, discord):
                return
            if await run_extra_command(command, args, message, client, discord, current_voice(message.guild)):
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
                channel_id = int(re.sub(r"\D", "", args[0] if args else ""))
                channel = client.get_channel(channel_id) or await client.fetch_channel(channel_id)
                if not hasattr(channel, "connect"):
                    raise ValueError("not a voice channel")
                voice = current_voice(channel.guild)
                if voice and not voice.is_connected():
                    await voice.disconnect(force=True)
                    voice = None
                if voice:
                    with contextlib.suppress(Exception):
                        await set_screenshare(voice, False)
                    await voice.move_to(channel)
                else:
                    voice = await channel.connect(reconnect=True, timeout=60.0)
                voice_flags.pop(channel.guild.id, None)
                if len(args) > 1:
                    await play_file(voice, args[1])
                else:
                    play_silent_audio(voice, discord)
                await verify_voice_connection(voice)
                await message.channel.send(
                    "-# connected to voice" + (" | audio in loop" if len(args) > 1 else " | silent loop active"),
                    allowed_mentions=discord.AllowedMentions.none())
                return
            if command == "mp3":
                voice = current_voice(message.guild)
                if not voice:
                    raise ValueError("join voice first")
                await play_file(voice, args[0] if args else "")
                await message.channel.send("-# audio looping | stop switches to silence, leave disconnects from voice",
                                           allowed_mentions=discord.AllowedMentions.none())
                return
            if command == "leave":
                voice = current_voice(message.guild)
                if voice:
                    with contextlib.suppress(Exception):
                        await set_screenshare(voice, False)
                    voice.stop()
                    await voice.disconnect()
                    voice_flags.pop(voice.guild.id, None)
                await message.channel.send("-# disconnected from voice" if voice else "-# not connected to voice",
                                           allowed_mentions=discord.AllowedMentions.none())
                return
            if command in {"def", "undef", "mute", "unmute"}:
                voice = current_voice(message.guild)
                if not voice:
                    raise ValueError("not in voice")
                change = {"def": ("deaf", True), "undef": ("deaf", False),
                          "mute": ("mute", True), "unmute": ("mute", False)}[command]
                await push_voice_state(voice, **{change[0]: change[1]})
                return
            if command in {"camera", "cam", "video"}:
                voice = current_voice(message.guild)
                if not voice:
                    raise ValueError("join voice first")
                value = on_off("camera", args, flags_for(voice.guild)["video"])
                await push_voice_state(voice, video=value)
                await message.channel.send(f"-# camera {'on' if value else 'off'}",
                                           allowed_mentions=discord.AllowedMentions.none())
                return
            if command in {"screenshare", "share", "golive"}:
                voice = current_voice(message.guild)
                if not voice:
                    raise ValueError("join voice first")
                value = on_off("screenshare", args, flags_for(voice.guild)["stream"])
                await set_screenshare(voice, value)
                await message.channel.send(f"-# screenshare {'on' if value else 'off'}",
                                           allowed_mentions=discord.AllowedMentions.none())
                return
            if command == "vcstate":
                voice = current_voice(message.guild)
                if not voice:
                    raise ValueError("not in voice")
                flags = flags_for(voice.guild)
                await message.channel.send(
                    "-# " + " | ".join(f"{name}: {'on' if flags[key] else 'off'}" for name, key in (
                        ("mute", "mute"), ("deaf", "deaf"), ("camera", "video"), ("screenshare", "stream"))),
                    allowed_mentions=discord.AllowedMentions.none())
                return
            if command in {"volume", "vol"}:
                value = int(args[0] if args else "")
                if not 0 <= value <= 200:
                    raise ValueError("volume range")
                volume = value / 100
                voice = current_voice(message.guild)
                if voice and isinstance(voice.source, discord.PCMVolumeTransformer):
                    voice.source.volume = volume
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
                detail = str(error)[:300] if isinstance(error, (ValueError, FileNotFoundError)) else "operation failed; check access and permissions"
                await message.channel.send(f"error: {command} — {detail}", allowed_mentions=discord.AllowedMentions.none())
            except Exception:
                pass

    await client.start(token)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
