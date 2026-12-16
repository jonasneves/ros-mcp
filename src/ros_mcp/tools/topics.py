import asyncio
import base64
import json
import math
import re
import time
from typing import Annotated

from fastmcp import FastMCP
from fastmcp.tools.tool import ToolResult
from mcp.types import ImageContent, TextContent, ToolAnnotations
from pydantic import Field

from ros_mcp.utils.websocket import (
    WebSocketManager,
    extract_service_failure_error,
    image_jpeg,
    is_image_like,
    shrink,
)

# Base controllers drop a velocity command that is not refreshed (turtlesim after 1 s,
# ros2_control's diff_drive_controller after 0.5 s by default), so a held velocity is re-sent.
_CMD_VEL_PERIOD_S = 0.1

_TWIST_STOP = {"linear": {"x": 0.0}, "angular": {"z": 0.0}}
_STOPPED = "Stopped by stop_robots"
_STAMPED_HEADER = {"stamp": {"sec": 0, "nanosec": 0}, "frame_id": ""}

Seconds = Annotated[float, Field(ge=0)]


def _wrap_twist(msg_type: str, twist: dict) -> dict:
    """Wrap a Twist dict in a TwistStamped envelope when the msg_type requires it."""
    if "TwistStamped" in msg_type:
        return {"header": _STAMPED_HEADER, "twist": twist}
    return twist


def is_velocity_topic(topic: str, msg_type: str) -> bool:
    """A Twist or TwistStamped topic whose name starts with cmd_vel (/cmd_vel, /a/cmd_vel_nav)."""
    return topic.split("/")[-1].startswith("cmd_vel") and bool(
        re.search(r"geometry_msgs/(msg/)?Twist(Stamped)?$", msg_type)
    )


def _hold(ws_manager: WebSocketManager, messages: dict[str, dict], duration: float) -> str | None:
    """Publish each {topic: msg} every _CMD_VEL_PERIOD_S for `duration` seconds.
    Returns an error string if a send fails."""
    end = time.monotonic() + duration
    while (remaining := end - time.monotonic()) > 0:
        if ws_manager.stopped():
            return _STOPPED
        for topic, msg in messages.items():
            if err := ws_manager.send({"op": "publish", "topic": topic, "msg": msg}):
                return err
        time.sleep(min(_CMD_VEL_PERIOD_S, remaining))
    return _STOPPED if ws_manager.stopped() else None


def _with_images(payload: dict, images: list[bytes]) -> dict | ToolResult:
    if not images:
        return payload
    return ToolResult(
        content=[TextContent(type="text", text=json.dumps(payload))]
        + [
            ImageContent(type="image", data=base64.b64encode(i).decode(), mimeType="image/jpeg")
            for i in images
        ],
        structured_content=payload,
    )


def _split_image(msg: dict, max_array_len: int) -> tuple[dict, bytes | None]:
    """A message ready to return, and its picture when it is an image."""
    if is_image_like(msg) and (jpeg := image_jpeg(msg)):
        return {k: v for k, v in msg.items() if k != "data"}, jpeg
    return shrink(msg, max_array_len), None


def register_topic_tools(
    mcp: FastMCP,
    ws_manager: WebSocketManager,
) -> None:
    def _publish_motion(topics: dict[str, tuple[str, dict]], duration: float) -> str | None:
        """Advertise each {topic: (msg_type, twist)}, hold the velocities for `duration`,
        then stop every robot. Returns an error string on failure, or None on success."""
        for topic, (msg_type, _) in topics.items():
            if problem := ws_manager.publish_problem(topic, msg_type, []):
                return problem
            if err := ws_manager.send({"op": "advertise", "topic": topic, "type": msg_type}):
                return f"Failed to advertise {topic}: {err}"
        try:
            return _hold(
                ws_manager,
                {t: _wrap_twist(ty, twist) for t, (ty, twist) in topics.items()},
                duration,
            )
        finally:
            # The stop belongs in `finally`: a robot left moving is the one failure mode
            # that must not survive an error.
            for topic, (msg_type, _) in topics.items():
                ws_manager.send(
                    {"op": "publish", "topic": topic, "msg": _wrap_twist(msg_type, _TWIST_STOP)}
                )
                ws_manager.send({"op": "unadvertise", "topic": topic})

    @mcp.tool(
        description=("Get list of all available ROS topics.\nExample:\nget_topics()"),
        annotations=ToolAnnotations(
            title="Get Topics",
            readOnlyHint=True,
        ),
    )
    def get_topics() -> dict:
        message = {
            "op": "call_service",
            "service": "/rosapi/topics",
            "type": "rosapi/Topics",
            "args": {},
            "id": "get_topics_request_1",
        }

        with ws_manager:
            response = ws_manager.request(message)

        if err := extract_service_failure_error(response):
            return err

        if "values" in response:
            values = response["values"]
            topics = values.get("topics", [])
            types = values.get("types", [])
            return {"topics": topics, "types": types, "topic_count": len(topics)}

        return {"warning": "No topics found"}

    @mcp.tool(
        description=(
            "Get the message type for a specific topic.\nExample:\nget_topic_type('/cmd_vel')"
        ),
        annotations=ToolAnnotations(
            title="Get Topic Type",
            readOnlyHint=True,
        ),
    )
    def get_topic_type(topic: str) -> dict:
        if not topic or not topic.strip():
            return {"error": "Topic name cannot be empty"}

        message = {
            "op": "call_service",
            "service": "/rosapi/topic_type",
            "type": "rosapi/TopicType",
            "args": {"topic": topic},
            "id": f"get_topic_type_request_{topic.replace('/', '_')}",
        }

        with ws_manager:
            response = ws_manager.request(message)

        if err := extract_service_failure_error(response):
            return err

        if "values" in response:
            topic_type = response["values"].get("type", "")
            if topic_type:
                return {"topic": topic, "type": topic_type}
            return {"error": f"Topic {topic} does not exist or has no type"}

        return {"error": f"Failed to get type for topic {topic}"}

    @mcp.tool(
        description=(
            "Get detailed information about a specific topic including its type, publishers, and subscribers.\n"
            "Example:\n"
            "get_topic_details('/cmd_vel')"
        ),
        annotations=ToolAnnotations(
            title="Get Topic Details",
            readOnlyHint=True,
        ),
    )
    def get_topic_details(topic: str) -> dict:
        if not topic or not topic.strip():
            return {"error": "Topic name cannot be empty"}

        result = {
            "topic": topic,
            "type": "unknown",
            "publishers": [],
            "subscribers": [],
        }

        topic_slug = topic.replace("/", "_")

        with ws_manager:
            type_resp = ws_manager.request(
                {
                    "op": "call_service",
                    "service": "/rosapi/topic_type",
                    "type": "rosapi/TopicType",
                    "args": {"topic": topic},
                    "id": f"get_topic_type_{topic_slug}",
                }
            )
            if "values" in type_resp:
                result["type"] = type_resp["values"].get("type", "unknown")

            pub_resp = ws_manager.request(
                {
                    "op": "call_service",
                    "service": "/rosapi/publishers",
                    "type": "rosapi/Publishers",
                    "args": {"topic": topic},
                    "id": f"get_publishers_{topic_slug}",
                }
            )
            if "values" in pub_resp:
                result["publishers"] = pub_resp["values"].get("publishers", [])

            sub_resp = ws_manager.request(
                {
                    "op": "call_service",
                    "service": "/rosapi/subscribers",
                    "type": "rosapi/Subscribers",
                    "args": {"topic": topic},
                    "id": f"get_subscribers_{topic_slug}",
                }
            )
            if "values" in sub_resp:
                result["subscribers"] = sub_resp["values"].get("subscribers", [])

        result["publisher_count"] = len(result["publishers"])
        result["subscriber_count"] = len(result["subscribers"])

        if result["type"] == "unknown" and not result["publishers"] and not result["subscribers"]:
            return {"error": f"Topic {topic} not found or has no details available"}

        return result

    @mcp.tool(
        description=(
            "Get the complete structure/definition of a message type.\n"
            "Example:\n"
            "get_message_details('geometry_msgs/Twist')"
        ),
        annotations=ToolAnnotations(
            title="Get Message Details",
            readOnlyHint=True,
        ),
    )
    def get_message_details(message_type: str) -> dict:
        if not message_type or not message_type.strip():
            return {"error": "Message type cannot be empty"}

        message = {
            "op": "call_service",
            "service": "/rosapi/message_details",
            "type": "rosapi/MessageDetails",
            "args": {"type": message_type},
            "id": f"get_message_details_request_{message_type.replace('/', '_')}",
        }

        with ws_manager:
            response = ws_manager.request(message)

        if err := extract_service_failure_error(response):
            return err

        if "values" in response:
            typedefs = response["values"].get("typedefs", [])
            if typedefs:
                structure = {}
                for typedef in typedefs:
                    type_name = typedef.get("type", message_type)
                    field_names = typedef.get("fieldnames", [])
                    field_types = typedef.get("fieldtypes", [])
                    fields = dict(zip(field_names, field_types))
                    structure[type_name] = {"fields": fields, "field_count": len(fields)}

                return {"message_type": message_type, "structure": structure}
            return {"error": f"Message type {message_type} not found or has no definition"}

        return {"error": f"Failed to get details for message type {message_type}"}

    @mcp.tool(
        description=(
            "Subscribe to a ROS topic and return the first message received. An image "
            "(sensor_msgs/Image or CompressedImage) comes back as a picture in the same result.\n"
            "timeout is in seconds (default ROS_DEFAULT_TIMEOUT). msg_type may be omitted for a "
            "topic that already exists. Arrays longer than max_array_len items, and strings four "
            "times that, are cut to {length, head}; pass max_array_len=0 for the whole message.\n"
            "Example:\n"
            "subscribe_once(topic='/odom')\n"
            "subscribe_once(topic='/map', msg_type='nav_msgs/msg/OccupancyGrid', timeout=10.0)\n"
            "subscribe_once(topic='/camera/image_raw')"
        ),
        annotations=ToolAnnotations(title="Subscribe Once", readOnlyHint=True),
        output_schema=None,
    )
    def subscribe_once(
        topic: str,
        msg_type: str = "",
        timeout: Seconds | None = None,
        max_array_len: Annotated[int, Field(ge=0)] = 1000,
    ):
        with ws_manager:
            got, errors = ws_manager.collect(
                {topic: msg_type},
                ws_manager.default_timeout if timeout is None else timeout,
                max_messages=1,
            )
        if not got:
            if errors:
                return {"error": f"Rosbridge error: {'; '.join(errors)}"}
            return {"error": f"Timeout waiting for a message on {topic}"}
        msg, jpeg = _split_image(got[0][2], max_array_len)
        return _with_images({"msg": msg}, [jpeg] if jpeg else [])

    @mcp.tool(
        description=(
            "Subscribe to a topic for `duration` seconds (or until max_messages) and return the "
            "messages with the measured rate_hz. For images, the last one comes back as a picture.\n"
            "queue_length and throttle_rate_ms (minimum ms between messages, 0 = every message) are "
            "applied by rosbridge; a throttle lowers the measured rate. Arrays longer than "
            "max_array_len items are cut to {length, head}; 0 keeps them whole.\n"
            "Example:\n"
            "subscribe_for_duration(topic='/scan', duration=5, max_messages=10)\n"
            "subscribe_for_duration(topic='/odom', duration=3, throttle_rate_ms=500)"
        ),
        annotations=ToolAnnotations(title="Subscribe for Duration", readOnlyHint=True),
        output_schema=None,
    )
    def subscribe_for_duration(
        topic: str,
        msg_type: str = "",
        duration: Seconds = 5.0,
        max_messages: Annotated[int, Field(ge=1)] = 100,
        queue_length: Annotated[int, Field(ge=1)] = 1,
        throttle_rate_ms: Annotated[int, Field(ge=0)] = 0,
        max_array_len: Annotated[int, Field(ge=0)] = 1000,
    ):
        with ws_manager:
            got, errors = ws_manager.collect(
                {topic: msg_type}, duration, max_messages, queue_length, throttle_rate_ms
            )
        messages, last_image = [], None
        for _, _, raw in got:
            msg, jpeg = _split_image(raw, max_array_len)
            messages.append(msg)
            last_image = jpeg or last_image
        result = {
            "topic": topic,
            "collected_count": len(messages),
            "messages": messages,
            "status_errors": errors,
        }
        if len(got) > 1 and got[-1][0] > got[0][0]:
            result["rate_hz"] = round((len(got) - 1) / (got[-1][0] - got[0][0]), 2)
        return _with_images(result, [last_image] if last_image else [])

    @mcp.tool(
        description=(
            "Publish a sequence of messages, each followed by its duration in seconds.\n"
            "rate_hz=0 (default) publishes each message once and then waits. rate_hz>0 re-publishes "
            "it at that rate for its duration: use rate_hz=10 for velocity commands, since base "
            "controllers stop when cmd_vel is not refreshed. End with a zero-velocity message.\n"
            "Prefer turn_by_angle / move_by_distance for a pure rotation or straight line: they "
            "compute the duration and stop the robot.\n"
            "Example - arc for 2 s, then stop:\n"
            "publish_for_durations(topic='/cmd_vel', msg_type='geometry_msgs/msg/Twist', "
            "messages=[{'linear': {'x': 0.5}, 'angular': {'z': 0.5}}, {'linear': {'x': 0.0}}], "
            "durations=[2, 0], rate_hz=10)"
        ),
        annotations=ToolAnnotations(title="Publish for Durations", destructiveHint=True),
    )
    def publish_for_durations(
        topic: str,
        msg_type: str,
        messages: list[dict],
        durations: list[Seconds],
        rate_hz: Annotated[float, Field(ge=0, le=100)] = 0,
    ) -> dict:
        if len(messages) != len(durations):
            return {"error": "messages and durations must have the same length"}

        published, ended = 0, False
        with ws_manager:
            if problem := ws_manager.publish_problem(topic, msg_type, messages):
                return {"error": problem}
            if err := ws_manager.send({"op": "advertise", "topic": topic, "type": msg_type}):
                return {"error": f"Failed to advertise topic: {err}"}
            try:
                for msg, duration in zip(messages, durations):
                    end = time.monotonic() + duration
                    while True:
                        if ws_manager.stopped():
                            return {"error": _STOPPED, "published_count": published}
                        if err := ws_manager.send({"op": "publish", "topic": topic, "msg": msg}):
                            return {"error": f"Failed to publish message {published + 1}: {err}"}
                        published += 1
                        remaining = end - time.monotonic()
                        if remaining <= 0:
                            break
                        if ws_manager.sleep(min(1 / rate_hz, remaining) if rate_hz else remaining):
                            return {"error": _STOPPED, "published_count": published}
                        if not rate_hz:
                            break
                errors = ws_manager.status_errors()
                ended = True
            finally:
                # Cut short on a velocity topic, the last velocity sent must not stand.
                if not ended and "Twist" in msg_type:
                    ws_manager.send(
                        {"op": "publish", "topic": topic, "msg": _wrap_twist(msg_type, _TWIST_STOP)}
                    )
                ws_manager.send({"op": "unadvertise", "topic": topic})

        return {"success": not errors, "published_count": published, "errors": errors}

    @mcp.tool(
        description=(
            "Rotate a robot in place by angle_deg degrees at angular_velocity rad/s, then stop.\n"
            "Positive angle = counterclockwise (left), negative = clockwise (right).\n"
            "Open loop: the velocity is held for |angle| / angular_velocity seconds, so the angle "
            "reached depends on the robot following the command; check the pose or odometry after.\n"
            "Example - 144 degrees clockwise at 1.0 rad/s on turtlesim:\n"
            "turn_by_angle(cmd_vel_topic='/ts1/turtle1/cmd_vel', msg_type='geometry_msgs/Twist', "
            "angle_deg=-144.0)"
        ),
        annotations=ToolAnnotations(title="Turn by Angle", destructiveHint=True),
    )
    def turn_by_angle(
        cmd_vel_topic: str,
        msg_type: str,
        angle_deg: float,
        angular_velocity: Annotated[float, Field(gt=0)] = 1.0,
    ) -> dict:
        angle_rad = math.radians(angle_deg)
        duration = abs(angle_rad) / angular_velocity
        twist = {"angular": {"z": math.copysign(angular_velocity, angle_rad)}}

        with ws_manager:
            if error := _publish_motion({cmd_vel_topic: (msg_type, twist)}, duration):
                return {"error": error}

        return {
            "success": True,
            "angle_deg": angle_deg,
            "angular_velocity": angular_velocity,
            "duration_s": round(duration, 4),
        }

    @mcp.tool(
        description=(
            "Drive a robot straight by distance_m metres at linear_velocity m/s, then stop.\n"
            "Positive distance = forward, negative = backward.\n"
            "Open loop: the velocity is held for |distance| / linear_velocity seconds, so the "
            "distance covered depends on the robot following the command; check the pose or "
            "odometry after.\n"
            "Example - forward 1 metre at 0.5 m/s on turtlesim:\n"
            "move_by_distance(cmd_vel_topic='/ts1/turtle1/cmd_vel', msg_type='geometry_msgs/Twist', "
            "distance_m=1.0)"
        ),
        annotations=ToolAnnotations(title="Move by Distance", destructiveHint=True),
    )
    def move_by_distance(
        cmd_vel_topic: str,
        msg_type: str,
        distance_m: float,
        linear_velocity: Annotated[float, Field(gt=0)] = 0.5,
    ) -> dict:
        duration = abs(distance_m) / linear_velocity
        twist = {"linear": {"x": math.copysign(linear_velocity, distance_m)}}

        with ws_manager:
            if error := _publish_motion({cmd_vel_topic: (msg_type, twist)}, duration):
                return {"error": error}

        return {
            "success": True,
            "distance_m": distance_m,
            "linear_velocity": linear_velocity,
            "duration_s": round(duration, 4),
        }

    @mcp.tool(
        description=(
            "Move several robots at once for `duration` seconds, then stop them all.\n"
            "Each entry in robots needs cmd_vel_topic and msg_type, plus linear_x (m/s) and/or "
            "angular_z (rad/s). get_connected_robots() lists the topics and types.\n"
            "Example - three turtlesim instances forward for 2 seconds:\n"
            "move_robots(robots=["
            "{'cmd_vel_topic': '/ts1/turtle1/cmd_vel', 'msg_type': 'geometry_msgs/Twist', 'linear_x': 1.0}, "
            "{'cmd_vel_topic': '/ts2/turtle1/cmd_vel', 'msg_type': 'geometry_msgs/Twist', 'linear_x': 1.0}, "
            "{'cmd_vel_topic': '/ts3/turtle1/cmd_vel', 'msg_type': 'geometry_msgs/Twist', 'linear_x': 1.0}"
            "], duration=2.0)"
        ),
        annotations=ToolAnnotations(title="Move Robots", destructiveHint=True),
    )
    def move_robots(robots: list[dict], duration: Seconds = 2.0) -> dict:
        if not robots:
            return {"error": "robots list cannot be empty"}

        topics: dict[str, tuple[str, dict]] = {}
        for i, robot in enumerate(robots):
            topic = str(robot.get("cmd_vel_topic", "")).strip()
            msg_type = str(robot.get("msg_type", "")).strip()
            if not topic or not msg_type:
                return {"error": f"Robot {i}: cmd_vel_topic and msg_type are required"}
            try:
                twist = {
                    "linear": {"x": float(robot.get("linear_x", 0.0))},
                    "angular": {"z": float(robot.get("angular_z", 0.0))},
                }
            except (ValueError, TypeError):
                return {"error": f"Robot {i}: linear_x and angular_z must be numbers"}
            topics[topic] = (msg_type, twist)

        with ws_manager:
            if error := _publish_motion(topics, duration):
                return {"error": error}

        return {"success": True, "duration_s": duration, "topics": list(topics)}

    @mcp.tool(
        description=(
            "Stop every robot now: ends any motion tool still running (turn_by_angle, "
            "move_by_distance, move_robots, publish_for_durations), cancels the action goals "
            "send_action_goal sent that have not finished, and publishes a zero velocity to every "
            "Twist topic whose name starts with cmd_vel. Answers while another tool is running; "
            "a motion tool waiting its turn does not start.\n"
            "Example:\nstop_robots()"
        ),
        annotations=ToolAnnotations(title="Stop Robots", destructiveHint=True, idempotentHint=True),
    )
    async def stop_robots() -> dict:
        # async, so it does not queue behind the motion it is meant to end, and on its own
        # socket, so it does not interleave with that motion's messages.
        ws_manager.stop_count += 1
        cancelled, unattended = [], []
        for goal_id, goal in list(ws_manager.running_goals.items()):
            try:
                goal["ws"].send(
                    json.dumps(
                        {"op": "cancel_action_goal", "id": goal_id, "action": goal["action"]}
                    )
                )
                cancelled.append(goal_id)
            except Exception:
                pass
            # A goal send_action_goal is still waiting on is closed by that call when the
            # cancelled result arrives; one it left running has no reader, so it ends here.
            if not goal["attended"] and ws_manager.running_goals.pop(goal_id, None):
                unattended.append(goal["ws"])

        def zero_all() -> list[str]:
            ws = None
            try:
                ws = ws_manager.open()
                ws.send(json.dumps({"op": "call_service", "service": "/rosapi/topics", "args": {}}))
                values = json.loads(ws.recv()).get("values") or {}
                stopped = []
                for topic, msg_type in zip(values.get("topics", []), values.get("types", [])):
                    if not is_velocity_topic(topic, msg_type):
                        continue
                    stop = json.dumps(
                        {"op": "publish", "topic": topic, "msg": _wrap_twist(msg_type, _TWIST_STOP)}
                    )
                    ws.send(json.dumps({"op": "advertise", "topic": topic, "type": msg_type}))
                    for _ in range(3):
                        ws.send(stop)
                    stopped.append(topic)
                time.sleep(0.2)  # let rosbridge publish, and the cancels go out, before closing
                return stopped
            finally:
                if ws:
                    ws.close()
                for goal_ws in unattended:
                    goal_ws.close()

        try:
            stopped = await asyncio.to_thread(zero_all)
        except Exception as e:
            return {"error": f"Could not reach rosbridge to send the stop: {e}"}
        return {"stopped_topics": stopped, "cancelled_goals": cancelled}

    @mcp.tool(
        description=(
            "Publish a single message to a ROS topic.\n"
            "Example:\n"
            "publish_once(topic='/chatter', msg_type='std_msgs/msg/String', msg={'data': 'hello'})"
        ),
        annotations=ToolAnnotations(title="Publish Once", destructiveHint=True),
    )
    def publish_once(topic: str, msg_type: str, msg: dict) -> dict:
        with ws_manager:
            if problem := ws_manager.publish_problem(topic, msg_type, [msg]):
                return {"error": problem}
            if err := ws_manager.send({"op": "advertise", "topic": topic, "type": msg_type}):
                return {"error": f"Failed to advertise topic: {err}"}
            try:
                if err := ws_manager.send({"op": "publish", "topic": topic, "msg": msg}):
                    return {"error": f"Failed to publish message: {err}"}
                errors = ws_manager.status_errors()
            finally:
                ws_manager.send({"op": "unadvertise", "topic": topic})

        if errors:
            return {"error": f"Publish failed: {'; '.join(errors)}"}
        return {"success": True}
