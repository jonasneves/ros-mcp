import math
from typing import Annotated

from fastmcp import FastMCP
from mcp.types import ToolAnnotations
from pydantic import Field

from ros_mcp.utils.websocket import WebSocketManager

_TF_TOPICS = {"/tf": "tf2_msgs/msg/TFMessage", "/tf_static": "tf2_msgs/msg/TFMessage"}

Vec = tuple[float, float, float]
Quat = tuple[float, float, float, float]  # x, y, z, w
Transform = tuple[Vec, Quat]


def _q_mul(a: Quat, b: Quat) -> Quat:
    ax, ay, az, aw = a
    bx, by, bz, bw = b
    return (
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
        aw * bw - ax * bx - ay * by - az * bz,
    )


def _rotate(q: Quat, v: Vec) -> Vec:
    x, y, z, _ = _q_mul(_q_mul(q, (*v, 0.0)), (-q[0], -q[1], -q[2], q[3]))
    return (x, y, z)


def compose(a: Transform, b: Transform) -> Transform:
    """a then b: the transform of b's child frame expressed in a's parent frame."""
    r = _rotate(a[1], b[0])
    return ((a[0][0] + r[0], a[0][1] + r[1], a[0][2] + r[2]), _q_mul(a[1], b[1]))


def invert(t: Transform) -> Transform:
    q = (-t[1][0], -t[1][1], -t[1][2], t[1][3])
    r = _rotate(q, t[0])
    return ((-r[0], -r[1], -r[2]), q)


def frames_from(messages: list[tuple[float, str, dict]]) -> dict[str, dict]:
    """{child: {"parent", "transform", "static"}} from collected TFMessages, latest wins."""
    frames: dict[str, dict] = {}
    for _, topic, msg in messages:
        for t in msg.get("transforms", []):
            tr = t.get("transform", {})
            p, q = tr.get("translation", {}), tr.get("rotation", {})
            frames[t.get("child_frame_id", "").lstrip("/")] = {
                "parent": t.get("header", {}).get("frame_id", "").lstrip("/"),
                "transform": (
                    (p.get("x", 0.0), p.get("y", 0.0), p.get("z", 0.0)),
                    (q.get("x", 0.0), q.get("y", 0.0), q.get("z", 0.0), q.get("w", 1.0)),
                ),
                "static": topic == "/tf_static",
            }
    return frames


def _to_root(frames: dict[str, dict], frame: str) -> tuple[list[str], Transform]:
    """The chain from `frame` up to its root, and the transform of `frame` in that root."""
    chain, t = [frame], ((0.0, 0.0, 0.0), (0.0, 0.0, 0.0, 1.0))
    while chain[-1] in frames and len(chain) <= len(frames):
        link = frames[chain[-1]]
        t = compose(link["transform"], t)
        chain.append(link["parent"])
    return chain, t


def lookup(frames: dict[str, dict], target: str, source: str) -> Transform | None:
    """The pose of `source` expressed in `target`, or None when they share no root."""
    target_chain, target_in_root = _to_root(frames, target)
    source_chain, source_in_root = _to_root(frames, source)
    if target_chain[-1] != source_chain[-1]:
        return None
    return compose(invert(target_in_root), source_in_root)


def register_tf_tools(mcp: FastMCP, ws_manager: WebSocketManager) -> None:
    def _listen(duration: float) -> tuple[dict[str, dict], list[str]]:
        with ws_manager:
            messages, errors = ws_manager.collect(_TF_TOPICS, duration, queue_length=100)
        return frames_from(messages), errors

    @mcp.tool(
        description=(
            "List the TF frames heard on /tf and /tf_static over `duration` seconds: each frame's "
            "parent and whether it is static, plus the roots. More than one root means the tree "
            "is split, and no transform exists between frames under different roots.\n"
            "Example:\nget_tf_tree()\nget_tf_tree(duration=5.0)  # for transforms slower than 1 Hz"
        ),
        annotations=ToolAnnotations(title="Get TF Tree", readOnlyHint=True),
    )
    def get_tf_tree(duration: Annotated[float, Field(gt=0, le=30)] = 2.0) -> dict:
        frames, errors = _listen(duration)
        if not frames:
            return {
                "error": "; ".join(errors) or f"No transforms on /tf or /tf_static in {duration} s"
            }
        roots = sorted({f["parent"] for f in frames.values()} - set(frames))
        return {
            "frames": {
                child: {"parent": f["parent"], "static": f["static"]}
                for child, f in sorted(frames.items())
            },
            "roots": roots,
        }

    @mcp.tool(
        description=(
            "The pose of source_frame expressed in target_frame, composed from the transforms "
            "heard on /tf and /tf_static over `duration` seconds. Translation in metres, rotation "
            "as a quaternion and as roll/pitch/yaw in degrees (REP-103: x forward, y left, z up).\n"
            "Uses the latest transform of each link without interpolating in time, so on a fast "
            "moving chain it can be off by one update period.\n"
            "Example - where is the lidar relative to the base:\n"
            "lookup_transform(target_frame='base_link', source_frame='lidar_link')"
        ),
        annotations=ToolAnnotations(title="Lookup Transform", readOnlyHint=True),
    )
    def lookup_transform(
        target_frame: str,
        source_frame: str,
        duration: Annotated[float, Field(gt=0, le=30)] = 2.0,
    ) -> dict:
        target, source = target_frame.lstrip("/"), source_frame.lstrip("/")
        frames, errors = _listen(duration)
        known = set(frames) | {f["parent"] for f in frames.values()}
        if missing := [f for f in (target, source) if f not in known]:
            return {
                "error": f"Frame not heard in {duration} s: {', '.join(missing)}",
                "frames": sorted(known),
            }
        result = lookup(frames, target, source)
        if result is None:
            return {"error": f"{target} and {source} are in separate TF trees"}
        (x, y, z), (qx, qy, qz, qw) = result
        return {
            "target_frame": target,
            "source_frame": source,
            "translation_m": {"x": x, "y": y, "z": z},
            "rotation_quaternion": {"x": qx, "y": qy, "z": qz, "w": qw},
            "rotation_rpy_deg": {
                "roll": math.degrees(
                    math.atan2(2 * (qw * qx + qy * qz), 1 - 2 * (qx * qx + qy * qy))
                ),
                "pitch": math.degrees(math.asin(max(-1.0, min(1.0, 2 * (qw * qy - qz * qx))))),
                "yaw": math.degrees(
                    math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz))
                ),
            },
        }
