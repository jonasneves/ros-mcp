import base64
import io
import itertools
import json
import sys
import threading
import time

import numpy as np
import websocket
from PIL import Image as PILImage

_request_ids = itertools.count(1)


def extract_service_failure_error(response: dict) -> dict | None:
    """Return an error dict if the rosbridge response indicates a service failure, else None."""
    if "result" in response and not response["result"]:
        error_msg = response.get("values", {}).get("message", "Service call failed")
        return {"error": f"Service call failed: {error_msg}"}
    if "error" in response:
        return {"error": f"WebSocket error: {response['error']}"}
    return None


def extract_provider_node(response: dict) -> str | None:
    """Extract a provider node name from a rosbridge service_node response.

    Handles both ``values`` and ``result`` response formats.
    """
    for key in ("values", "result"):
        data = response.get(key)
        if isinstance(data, dict):
            node = data.get("node", "")
            if node:
                return node
    return None


def parse_json(raw: str | bytes | None) -> dict | None:
    """Safely parse JSON from string or bytes, returning a dict or None."""
    if raw is None:
        return None
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", errors="replace")
    try:
        result = json.loads(raw)
        return result if isinstance(result, dict) else None
    except (json.JSONDecodeError, TypeError):
        return None


_IMAGE_FORMATS = ("jpeg", "jpg", "png", "bmp")
_RAW_ENCODINGS = {
    # encoding: (numpy dtype, channels)
    "rgb8": ("u1", 3),
    "bgr8": ("u1", 3),
    "rgba8": ("u1", 4),
    "bgra8": ("u1", 4),
    "mono8": ("u1", 1),
    "8uc1": ("u1", 1),
    "mono16": ("u2", 1),
    "16uc1": ("u2", 1),
    "32fc1": ("f4", 1),
}


def is_image_like(msg: dict) -> bool:
    """True for a sensor_msgs/Image or CompressedImage this module can decode."""
    if not isinstance(msg, dict) or not msg.get("data"):
        return False
    fmt = str(msg.get("format", "")).lower()
    if fmt:
        return "compresseddepth" not in fmt and any(f in fmt for f in _IMAGE_FORMATS)
    return (
        str(msg.get("encoding", "")).lower() in _RAW_ENCODINGS
        and isinstance(msg.get("width"), int)
        and isinstance(msg.get("height"), int)
    )


def image_jpeg(msg: dict, max_side: int = 1024) -> bytes | None:
    """A sensor_msgs/Image or CompressedImage as JPEG bytes, longest side at most max_side px.

    16-bit and float (depth) images are scaled to their own min..max, so they show shape,
    not metric depth. None when the message cannot be decoded.
    """
    try:
        raw = msg["data"]
        data = base64.b64decode(raw) if isinstance(raw, str) else bytes(raw)
        if msg.get("format"):
            img = PILImage.open(io.BytesIO(data))
        else:
            dtype, channels = _RAW_ENCODINGS[msg["encoding"].lower()]
            height, width = msg["height"], msg["width"]
            dt = np.dtype(dtype).newbyteorder(">" if msg.get("is_bigendian") else "<")
            # step may pad each row past width * channels
            arr = np.frombuffer(data, dtype=dt).reshape(height, -1)[:, : width * channels]
            arr = arr.reshape(height, width, channels)
            enc = msg["encoding"].lower()
            if enc.startswith("bgr"):
                arr = arr[:, :, [2, 1, 0]]
            elif enc == "rgba8":
                arr = arr[:, :, :3]
            if dtype != "u1":
                arr = np.nan_to_num(arr.astype("f8"), nan=0.0, posinf=0.0, neginf=0.0)
                lo, hi = float(arr.min()), float(arr.max())
                arr = (arr - lo) * (255.0 / (hi - lo)) if hi > lo else arr * 0
            arr = arr.astype("u1")
            img = PILImage.fromarray(arr[:, :, 0] if arr.shape[2] == 1 else arr)
        img = img.convert("L" if img.mode in ("L", "I;16", "I", "F") else "RGB")
        img.thumbnail((max_side, max_side))
        out = io.BytesIO()
        img.save(out, format="JPEG", quality=85)
        return out.getvalue()
    except Exception as e:
        print(f"[Image] Could not decode: {e}", file=sys.stderr)
        return None


def shrink(value, max_len: int):
    """Cut arrays past max_len items, and strings (rosbridge sends uint8[] as base64) past
    4 * max_len characters, to {"length", "head"}. max_len 0 keeps everything."""
    if not max_len:
        return value
    if isinstance(value, dict):
        return {k: shrink(v, max_len) for k, v in value.items()}
    if isinstance(value, list):
        if len(value) > max_len:
            return {"length": len(value), "head": [shrink(v, max_len) for v in value[:max_len]]}
        return [shrink(v, max_len) for v in value]
    if isinstance(value, str) and len(value) > 4 * max_len:
        # "length" counts characters; for a uint8[] that is its base64 text, 4/3 of its bytes
        return {"length": len(value), "head": value[:max_len]}
    return value


class WebSocketManager:
    def __init__(self, ip: str, port: int, default_timeout: float = 2.0):
        self.ip = ip
        self.port = port
        self.default_timeout = default_timeout
        self.ws = None
        self.lock = threading.RLock()
        self.stop_count = 0  # bumped by stop_robots; a held motion that sees it change ends
        self._call = threading.local()
        # A goal can only be cancelled on the connection that sent it, so each goal keeps
        # its own socket here from the moment it is sent until its result is read.
        # goal_id -> {"action", "ws", "attended": send_action_goal is still reading it}
        self.running_goals: dict[str, dict] = {}
        self.goals_lock = threading.Lock()

    def begin_call(self, stops: int | None, cancelled: threading.Event | None) -> None:
        """Set, for the tool call running in this thread, the stop_count it started at
        (taken before it queued, so a stop sent while it waited still ends it) and the
        event set when its client gives up on it."""
        self._call.stops, self._call.cancelled = stops, cancelled

    def stopped(self) -> bool:
        """Should this thread's tool call end its motion: stop_robots was called since it
        began, or its client cancelled it."""
        stops = getattr(self._call, "stops", None)
        cancelled = getattr(self._call, "cancelled", None)
        return (stops is not None and self.stop_count != stops) or bool(
            cancelled and cancelled.is_set()
        )

    def sleep(self, seconds: float) -> bool:
        """Sleep, waking early on a stop. Returns stopped()."""
        end = time.monotonic() + seconds
        while (remaining := end - time.monotonic()) > 0 and not self.stopped():
            time.sleep(min(0.05, remaining))
        return self.stopped()

    def set_ip(self, ip: str, port: int):
        self.ip = ip
        self.port = port
        print(f"[WebSocket] IP set to {self.ip}:{self.port}", file=sys.stderr)

    def open(self) -> websocket.WebSocket:
        """A new connection to rosbridge, apart from the shared one. Raises on failure."""
        return websocket.create_connection(
            f"ws://{self.ip}:{self.port}", timeout=self.default_timeout
        )

    def connect(self) -> str | None:
        """Connect to rosbridge. Returns None on success, or an error message."""
        with self.lock:
            if self.ws is not None and self.ws.connected:
                return None

            try:
                url = f"ws://{self.ip}:{self.port}"
                self.ws = websocket.create_connection(url, timeout=self.default_timeout)
                print(f"[WebSocket] Connected ({self.default_timeout}s timeout)", file=sys.stderr)
                return None
            except Exception as e:
                error_msg = f"[WebSocket] Connection error: {e}"
                print(error_msg, file=sys.stderr)
                self.ws = None
                return error_msg

    def send(self, message: dict) -> str | None:
        """Send a JSON-serializable message. Returns None on success, or an error message."""
        with self.lock:
            conn_error = self.connect()
            if conn_error:
                return conn_error

            if not self.ws:
                return "[WebSocket] Not connected, send aborted."

            try:
                self.ws.send(json.dumps(message))
                return None
            except TypeError as e:
                error_msg = f"[WebSocket] JSON serialization error: {e}"
                print(error_msg, file=sys.stderr)
                self.close()
                return error_msg
            except Exception as e:
                error_msg = f"[WebSocket] Send error: {e}"
                print(error_msg, file=sys.stderr)
                self.close()
                return error_msg

    def receive(self, timeout: float | None = None) -> str | bytes | None:
        """The next message from rosbridge, or None on timeout or error.

        A timeout leaves the connection open: closing it would drop every subscription on it,
        and a topic slower than the timeout would then never deliver. Only an error closes it
        (`self.ws` is None afterwards).
        """
        with self.lock:
            if not self.ws:
                return None
            try:
                self.ws.settimeout(timeout if timeout is not None else self.default_timeout)
                return self.ws.recv()
            except websocket.WebSocketTimeoutException:
                return None
            except Exception as e:
                print(f"[WebSocket] Receive error: {e}", file=sys.stderr)
                self.close()
                return None

    def rosapi(self, name: str, args: dict | None = None) -> dict:
        """The values of a /rosapi/<name> call, or {} when it fails."""
        response = self.request(
            {"op": "call_service", "service": f"/rosapi/{name}", "args": args or {}, "id": name}
        )
        self.rosapi_answered = "error" not in response
        values = response.get("values")
        return values if isinstance(values, dict) and response.get("result", True) else {}

    def publish_problem(self, topic: str, msg_type: str, messages: list[dict]) -> str | None:
        """Why publishing `messages` as `msg_type` on `topic` would fail, or None.

        ROS 2 rosbridge only logs a wrong type or field name on the robot and sends the
        client nothing, so without this check such a publish reports success and does nothing.
        """

        def short(t: str) -> str:
            return t.replace("/msg/", "/")

        existing = self.rosapi("topic_type", {"topic": topic}).get("type", "")
        if not self.rosapi_answered:
            return None  # no rosapi to check against; let rosbridge decide
        if existing and short(existing) != short(msg_type):
            return f"{topic} carries {existing}, not {msg_type}"
        typedefs = {
            short(t.get("type", "")): dict(zip(t.get("fieldnames", []), t.get("fieldtypes", [])))
            for t in self.rosapi("message_details", {"type": msg_type}).get("typedefs", [])
        }
        if not typedefs:
            return f"Unknown message type {msg_type}" if self.rosapi_answered else None

        def unknown(value, type_name: str, path: str) -> str | None:
            fields = typedefs.get(short(type_name))
            if isinstance(value, list):
                return next((u for v in value if (u := unknown(v, type_name, path))), None)
            if not isinstance(value, dict) or fields is None:
                return None
            for key, sub in value.items():
                if key not in fields:
                    return f"{type_name} has no field '{path}{key}' (fields: {', '.join(fields)})"
                if u := unknown(sub, fields[key], f"{path}{key}."):
                    return u
            return None

        return next((u for m in messages if (u := unknown(m, msg_type, ""))), None)

    def status_errors(self, wait: float = 0.1) -> list[str]:
        """Error statuses rosbridge sent within `wait` seconds. ROS 1 rosbridge answers a
        rejected advertise or publish this way; ROS 2 rosbridge sends none."""
        errors = []
        end = time.monotonic() + wait
        while (remaining := end - time.monotonic()) > 0:
            data = parse_json(self.receive(timeout=remaining))
            if data and data.get("op") == "status" and data.get("level") == "error":
                errors.append(data.get("msg", "Unknown error"))
        return errors

    def collect(
        self,
        topics: dict[str, str],
        duration: float,
        max_messages: int | None = None,
        queue_length: int = 1,
        throttle_rate_ms: int = 0,
    ) -> tuple[list[tuple[float, str, dict]], list[str]]:
        """Subscribe to `topics` ({name: type}, "" lets rosbridge infer the type) for up to
        `duration` seconds or `max_messages`. Returns ([(arrival time, topic, msg)], errors)."""
        got: list[tuple[float, str, dict]] = []
        errors: list[str] = []
        for topic, msg_type in topics.items():
            sub = {
                "op": "subscribe",
                "topic": topic,
                "queue_length": queue_length,
                "throttle_rate": throttle_rate_ms,
            }
            if msg_type:
                sub["type"] = msg_type
            if err := self.send(sub):
                return got, [err]
        end = time.monotonic() + duration
        while (remaining := end - time.monotonic()) > 0:
            if max_messages is not None and len(got) >= max_messages:
                break
            raw = self.receive(timeout=min(remaining, 0.5))
            if raw is None:
                if self.ws is None:
                    errors.append("connection to rosbridge lost")
                    return got, errors
                continue
            data = parse_json(raw)
            if not data:
                continue
            if data.get("op") == "status" and data.get("level") == "error":
                errors.append(data.get("msg", "Unknown error"))
            elif data.get("op") == "publish" and data.get("topic") in topics:
                got.append((time.monotonic(), data["topic"], data.get("msg", {})))
        for topic in topics:
            self.send({"op": "unsubscribe", "topic": topic})
        return got, errors

    def request(self, message: dict, timeout: float | None = None) -> dict:
        """Send a request to rosbridge and return the parsed response.

        Returns ``{"error": ...}`` on connection, send, receive, or parse failure.
        """
        # The id is made unique and the answer matched on it: a timeout leaves the socket
        # open, so the late answer to an earlier request can arrive during this one.
        request_id = f"{message.get('id', 'req')}:{next(_request_ids)}"
        send_error = self.send({**message, "id": request_id})
        if send_error:
            return {"error": send_error}

        end = time.monotonic() + (timeout if timeout is not None else self.default_timeout)
        while (remaining := end - time.monotonic()) > 0:
            response = self.receive(timeout=remaining)
            if response is None:
                break
            parsed = parse_json(response)
            if parsed is None:
                print(f"[WebSocket] JSON decode error for response: {response}", file=sys.stderr)
                return {"error": "invalid_json", "raw": response}
            if parsed.get("id", request_id) == request_id:
                return parsed
        return {"error": "no response or timeout from rosbridge"}

    def close(self):
        with self.lock:
            if self.ws is None:
                return
            try:
                self.ws.close()
                print("[WebSocket] Closed", file=sys.stderr)
            except Exception as e:
                print(f"[WebSocket] Close error: {e}", file=sys.stderr)
            finally:
                self.ws = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        self.close()
