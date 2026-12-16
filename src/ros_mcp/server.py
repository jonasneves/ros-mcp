import argparse
import asyncio
import functools
import inspect
import os
import re
import sys
import threading
from pathlib import Path

import uvicorn
from fastmcp import FastMCP
from starlette.middleware import Middleware
from starlette.middleware.cors import CORSMiddleware

from ros_mcp.tools import register_all_tools
from ros_mcp.utils.websocket import WebSocketManager

# The dashboard can call this server from the browser, so its origins get CORS. Any other
# origin does not: with a wildcard, every web page open on this machine could drive the robot.
_DASHBOARD_ORIGINS = [
    "https://jonasneves.com",
    *filter(None, map(str.strip, os.getenv("ROS_MCP_CORS_ORIGINS", "").split(","))),
]
_LOCAL_ORIGIN = r"http://(localhost|127\.0\.0\.1)(:\d+)?"
_IP_OR_LOCALHOST = re.compile(r"^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-fA-F:]+\])(:\d+)?$")


class _KnownHost:
    """Refuse a request whose Host is a DNS name other than localhost. A hostile page can
    point its own name at 127.0.0.1 (DNS rebinding) and would then be same-origin with this
    server; an IP address or localhost cannot be rebound. ROS_MCP_ALLOWED_HOSTS adds names."""

    def __init__(self, app):
        self.app = app
        self.allowed = set(
            filter(None, map(str.strip, os.getenv("ROS_MCP_ALLOWED_HOSTS", "").split(",")))
        )

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            host = dict(scope["headers"]).get(b"host", b"").decode()
            if not _IP_OR_LOCALHOST.match(host) and host.split(":")[0] not in self.allowed:
                await send({"type": "http.response.start", "status": 421, "headers": []})
                await send({"type": "http.response.body", "body": b"Host not allowed"})
                return
        await self.app(scope, receive, send)


_HTTP_MIDDLEWARE = [
    Middleware(_KnownHost),
    Middleware(
        CORSMiddleware,
        allow_origins=_DASHBOARD_ORIGINS,
        allow_origin_regex=_LOCAL_ORIGIN,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["mcp-session-id"],
    ),
]


def init_server(mcp: FastMCP) -> None:
    """Wire up the WebSocket manager and register the ROS tools (only the read-only ones
    when ROS_MCP_READONLY is set)."""
    rosbridge_ip = os.getenv("ROSBRIDGE_IP", "127.0.0.1")
    rosbridge_port = int(os.getenv("ROSBRIDGE_PORT", "9090"))
    default_timeout = float(os.getenv("ROS_DEFAULT_TIMEOUT", "5.0"))

    ws_manager = WebSocketManager(rosbridge_ip, rosbridge_port, default_timeout=default_timeout)
    register_all_tools(
        _Registrar(mcp, ws_manager),
        ws_manager,
        rosbridge_ip=rosbridge_ip,
        rosbridge_port=rosbridge_port,
    )


class _Registrar:
    """Stands in for the FastMCP instance while the tools register: skips the tools that can
    change the robot when ROS_MCP_READONLY is set, and moves the rest off the event loop."""

    def __init__(self, mcp: FastMCP, ws_manager: WebSocketManager):
        self.mcp = mcp
        self.ws_manager = ws_manager
        self.read_only = os.getenv("ROS_MCP_READONLY", "").lower() in ("1", "true", "yes")
        self.one_at_a_time = asyncio.Lock()  # the sync tools share one rosbridge socket

    def tool(self, **kwargs):
        def register(fn):
            if self.read_only and not is_read_only(kwargs.get("annotations")):
                return fn
            return self.mcp.tool(**kwargs)(
                _off_the_event_loop(fn, self.one_at_a_time, self.ws_manager)
            )

        return register


def is_read_only(annotations) -> bool:
    """True for a tool that cannot change the robot: one annotated readOnlyHint, or
    destructiveHint=False (connect_to_robot, which only repoints this server)."""
    a = annotations
    return bool(a and (a.readOnlyHint or a.destructiveHint is False))


def _off_the_event_loop(fn, lock: asyncio.Lock, ws_manager: WebSocketManager):
    """Run a tool in a worker thread. Tools block for as long as the robot moves or a
    subscription lasts; on the event loop that would stall MCP pings, progress notifications
    and the relay connection for the whole call."""

    if inspect.iscoroutinefunction(fn):
        return fn  # an async tool opens its own socket and awaits its waits

    def call(stops, cancelled, args, kwargs):
        ws_manager.begin_call(stops, cancelled)
        try:
            return fn(*args, **kwargs)
        finally:
            ws_manager.begin_call(None, None)

    @functools.wraps(fn)
    async def run(*args, **kwargs):
        stops = ws_manager.stop_count  # before queueing: a stop sent while waiting counts
        cancelled = threading.Event()
        await lock.acquire()
        work = asyncio.ensure_future(asyncio.to_thread(call, stops, cancelled, args, kwargs))
        # The lock goes back when the thread has returned, not when this coroutine ends: a
        # client that gives up cancels the coroutine at once, and the next tool would then
        # share, and close, the socket the thread is still using.
        work.add_done_callback(lambda _: lock.release())
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            cancelled.set()  # ends this call's motion; the thread itself cannot be cancelled
            raise

    return run


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="ROS MCP Server - Connect to ROS robots via MCP protocol"
    )
    parser.add_argument(
        "--transport",
        choices=["stdio", "http", "streamable-http", "relay"],
        default="stdio",
        help="MCP transport protocol to use (default: stdio). relay: reach this server from "
        "claude.ai, Cursor or VS Code through relay.site-mcp.com, behind GitHub sign-in "
        "(needs ROS_MCP_RELAY_ALLOW)",
    )
    parser.add_argument(
        "--host", default="127.0.0.1", help="Host for HTTP transports (default: 127.0.0.1)"
    )
    parser.add_argument(
        "--port", type=int, default=9000, help="Port for HTTP transports (default: 9000)"
    )
    return parser


RELAY_KEY = Path.home() / ".config" / "ros-mcp" / "relay.key"


def relay_allow(env=os.environ) -> list:
    return [s.strip() for s in env.get("ROS_MCP_RELAY_ALLOW", "").split(",") if s.strip()]


def _serve_relay(mcp: FastMCP) -> None:
    """The same tools through the MCP relay (github.com/jonasneves/mcp-relay). They move a
    robot, so this refuses to start unless ROS_MCP_RELAY_ALLOW names the GitHub logins that
    may sign in; the relay answers no one else."""
    from ros_mcp.utils.relay_client import load_or_create_key, mcp_url, serve_mcp

    allow = relay_allow()
    if not allow:
        sys.exit(
            "ros-mcp --transport relay: set ROS_MCP_RELAY_ALLOW=<your-github-login>. The relay "
            "answers only a caller signed in with GitHub as one of those accounts."
        )
    key = load_or_create_key(RELAY_KEY)
    print(
        f"Transport: relay -> {mcp_url(key, signed=True)}  (sign-in as {', '.join(allow)})",
        file=sys.stderr,
        flush=True,
    )
    asyncio.run(
        serve_mcp(
            mcp,
            key=key,
            allow=allow,
            name="ros-mcp",
            offline="ros-mcp is not reachable: `ros-mcp --transport relay` is not running next to rosbridge.",
        )
    )


def main() -> None:
    args = _build_arg_parser().parse_args()

    mcp = FastMCP("ros-mcp")
    init_server(mcp)

    if args.transport == "stdio":
        mcp.run(transport="stdio")
        return

    if args.transport == "relay":
        _serve_relay(mcp)
        return

    print(f"Transport: {args.transport} -> http://{args.host}:{args.port}", file=sys.stderr)

    uvicorn.run(mcp.http_app(middleware=_HTTP_MIDDLEWARE), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
