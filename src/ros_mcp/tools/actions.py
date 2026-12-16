import asyncio
import json
import threading
import time
import uuid
from typing import Annotated

import websocket
from fastmcp import Context, FastMCP
from mcp.types import ToolAnnotations
from pydantic import Field

from ros_mcp.utils.websocket import WebSocketManager, extract_service_failure_error

ACTION_STATUS_MAP = {
    0: "STATUS_UNKNOWN",
    1: "STATUS_ACCEPTED",
    2: "STATUS_EXECUTING",
    3: "STATUS_CANCELING",
    4: "STATUS_SUCCEEDED",
    5: "STATUS_CANCELED",
    6: "STATUS_ABORTED",
}


def _parse_typedef(typedefs: list) -> dict:
    """Parse the first rosbridge typedef into fields/field_details/constants dict."""
    if not typedefs:
        return {}

    typedef = typedefs[0]
    field_names = typedef.get("fieldnames", [])
    field_types = typedef.get("fieldtypes", [])
    field_array_len = typedef.get("fieldarraylen", [])
    examples = typedef.get("examples", [])
    const_names = typedef.get("constnames", [])
    const_values = typedef.get("constvalues", [])

    fields = dict(zip(field_names, field_types))
    field_details = {
        name: {
            "type": ftype,
            "array_length": field_array_len[i] if i < len(field_array_len) else -1,
            "example": examples[i] if i < len(examples) else None,
        }
        for i, (name, ftype) in enumerate(zip(field_names, field_types))
    }

    return {
        "fields": fields,
        "field_count": len(fields),
        "field_details": field_details,
        "message_type": typedef.get("type", ""),
        "examples": examples,
        "constants": dict(zip(const_names, const_values)) if const_names else {},
    }


def _get_available_services(ws_manager: WebSocketManager) -> list | None:
    """Return the list of available rosbridge services, or None on error."""
    with ws_manager:
        response = ws_manager.request(
            {
                "op": "call_service",
                "service": "/rosapi/services",
                "type": "rosapi/Services",
                "args": {},
                "id": "check_available_services",
            }
        )
    if extract_service_failure_error(response):
        return None
    return response.get("values", {}).get("services", [])


def _check_required_services(
    ws_manager: WebSocketManager,
    required: list[str],
    feature_name: str,
    filter_keyword: str = "",
) -> tuple[list[str] | None, dict | None]:
    """Check that required rosbridge services are available.

    Returns (available_services, error_response).  When error_response is not
    None the caller should return it immediately.
    """
    available = _get_available_services(ws_manager)
    if available is None:
        return None, {
            "warning": "Cannot check service availability",
            "compatibility": {
                "issue": "Cannot determine available services",
                "required_services": required,
                "suggestion": "Ensure rosbridge is running and rosapi is available",
            },
        }

    missing = [svc for svc in required if svc not in available]
    if missing:
        return available, {
            "warning": f"{feature_name} not supported by this rosbridge/rosapi version",
            "compatibility": {
                "issue": f"Required {feature_name.lower()} services are not available",
                "missing_services": missing,
                "required_services": required,
                "available_services": (
                    [s for s in available if filter_keyword in s] if filter_keyword else []
                ),
                "suggestion": f"This rosbridge version doesn't support {feature_name.lower()} services",
            },
        }

    return available, None


def register_action_tools(
    mcp: FastMCP,
    ws_manager: WebSocketManager,
) -> None:
    @mcp.tool(
        description=(
            "Get list of all available ROS actions. Works only with ROS 2.\nExample:\nget_actions()"
        ),
        annotations=ToolAnnotations(
            title="Get Actions",
            readOnlyHint=True,
        ),
    )
    def get_actions() -> dict:
        _, err = _check_required_services(
            ws_manager, ["/rosapi/action_servers"], "Action listing", "action"
        )
        if err:
            return err

        message = {
            "op": "call_service",
            "service": "/rosapi/action_servers",
            "type": "rosapi/ActionServers",
            "args": {},
            "id": "get_actions_request_1",
        }

        with ws_manager:
            response = ws_manager.request(message)

        if err := extract_service_failure_error(response):
            return err

        if "values" in response:
            actions = response["values"].get("action_servers", [])
            return {"actions": actions, "action_count": len(actions)}

        return {"warning": "No actions found or /rosapi/action_servers service not available"}

    @mcp.tool(
        description=(
            "Get complete action details including type, goal, result, and feedback structures. Works only with ROS 2.\n"
            "Example:\nget_action_details('/turtle1/rotate_absolute')"
        ),
        annotations=ToolAnnotations(
            title="Get Action Details",
            readOnlyHint=True,
        ),
    )
    def get_action_details(action: str) -> dict:
        if not action or not action.strip():
            return {"error": "Action name cannot be empty"}

        available_services, err = _check_required_services(
            ws_manager, ["/rosapi/interfaces"], "Action type resolution", "interface"
        )
        if err:
            err["action"] = action
            return err

        # rosapi cannot report an action's type, so it is matched by name against the
        # installed action interfaces: /ts1/turtle1/rotate_absolute -> .../RotateAbsolute.
        action_type = "unknown"
        action_interfaces = []

        if action_type == "unknown":
            interfaces_message = {
                "op": "call_service",
                "service": "/rosapi/interfaces",
                "type": "rosapi/Interfaces",
                "args": {},
                "id": f"get_interfaces_for_action_{action.replace('/', '_')}",
            }

            with ws_manager:
                interfaces_response = ws_manager.request(interfaces_message)

            if "values" in interfaces_response:
                interfaces = interfaces_response["values"].get("interfaces", [])
                action_interfaces = [iface for iface in interfaces if "/action/" in iface]
                wanted = action.split("/")[-1].replace("_", "").lower()
                for iface in action_interfaces:
                    if iface.split("/")[-1].lower() == wanted:
                        action_type = iface
                        break

        if action_type == "unknown":
            return {
                "error": f"Action type for {action} not found",
                "action": action,
                "available_action_types": action_interfaces,
                "suggestion": "This action might not be available or use a different naming pattern",
            }

        # Check that detail services are available before querying them
        detail_service_names = [
            "/rosapi/action_goal_details",
            "/rosapi/action_result_details",
            "/rosapi/action_feedback_details",
        ]
        missing = [svc for svc in detail_service_names if svc not in available_services]
        if missing:
            return {
                "action": action,
                "action_type": action_type,
                "goal": {},
                "result": {},
                "feedback": {},
                "compatibility": {
                    "issue": "Required action detail services are not available",
                    "missing_services": missing,
                    "required_services": detail_service_names,
                    "available_services": [s for s in available_services if "action" in s],
                    "note": "Action type found, but detailed structures are not available",
                },
            }

        result = {
            "action": action,
            "action_type": action_type,
            "goal": {},
            "result": {},
            "feedback": {},
        }

        detail_services = {
            "goal": ("action_goal_details", "ActionGoalDetails"),
            "result": ("action_result_details", "ActionResultDetails"),
            "feedback": ("action_feedback_details", "ActionFeedbackDetails"),
        }
        type_slug = action_type.replace("/", "_")

        for key, (service_suffix, type_suffix) in detail_services.items():
            detail_message = {
                "op": "call_service",
                "service": f"/rosapi/{service_suffix}",
                "type": f"rosapi_msgs/srv/{type_suffix}",
                "args": {"type": action_type},
                "id": f"get_{service_suffix}_{type_slug}",
            }

            detail_response = ws_manager.request(detail_message)
            if "values" in detail_response and "error" not in detail_response:
                typedefs = detail_response["values"].get("typedefs", [])
                if typedefs:
                    result[key] = _parse_typedef(typedefs)

        if not result["goal"] and not result["result"] and not result["feedback"]:
            return {
                "action": action,
                "action_type": action_type,
                "error": f"Action type {action_type} found but has no definition",
            }

        return result

    @mcp.tool(
        description=(
            "Get action status for a specific action name. Works only with ROS 2.\n"
            "Example:\nget_action_status('/fibonacci')"
        ),
        annotations=ToolAnnotations(
            title="Get Action Status",
            readOnlyHint=True,
        ),
    )
    def get_action_status(action_name: str) -> dict:
        if not action_name or not action_name.strip():
            return {"error": "Action name cannot be empty"}

        if not action_name.startswith("/"):
            action_name = f"/{action_name}"

        status_topic = f"{action_name}/_action/status"

        with ws_manager:
            send_error = ws_manager.send(
                {
                    "op": "subscribe",
                    "topic": status_topic,
                    "type": "action_msgs/msg/GoalStatusArray",
                    "id": f"get_action_status_{action_name.replace('/', '_')}",
                }
            )
            if send_error:
                return {
                    "action_name": action_name,
                    "success": False,
                    "error": f"Failed to subscribe to status topic: {send_error}",
                }

            try:
                response = ws_manager.receive(timeout=3.0)
                if not response:
                    return {
                        "action_name": action_name,
                        "success": False,
                        "error": "No response from action status topic",
                    }

                try:
                    response_data = json.loads(response)
                except json.JSONDecodeError as e:
                    return {"error": f"Failed to parse status response: {e}"}

                if response_data.get("op") == "status" and response_data.get("level") == "error":
                    return {
                        "error": f"Action status error: {response_data.get('msg', 'Unknown error')}"
                    }

                status_list = response_data.get("msg", {}).get("status_list")
                if status_list is None:
                    return {
                        "action_name": action_name,
                        "success": True,
                        "active_goals": [],
                        "goal_count": 0,
                        "note": f"No active goals found for action {action_name}",
                    }

                active_goals = []
                for item in status_list:
                    goal_info = item.get("goal_info", {})
                    status = item.get("status", -1)
                    stamp = goal_info.get("stamp", {})
                    active_goals.append(
                        {
                            "goal_id": goal_info.get("goal_id", {}).get("uuid", "unknown"),
                            "status": status,
                            "status_text": ACTION_STATUS_MAP.get(status, "UNKNOWN"),
                            "timestamp": f"{stamp.get('sec', 0)}.{stamp.get('nanosec', 0)}",
                        }
                    )
            finally:
                ws_manager.send({"op": "unsubscribe", "topic": status_topic})

        return {
            "action_name": action_name,
            "success": True,
            "active_goals": active_goals,
            "goal_count": len(active_goals),
            "note": f"Found {len(active_goals)} active goal(s) for action {action_name}",
        }

    running = ws_manager.running_goals

    def _next(ws: websocket.WebSocket, wait: float) -> dict | None:
        """The next action message on `ws` within `wait` seconds, or None."""
        try:
            ws.settimeout(max(wait, 0.01))
            data = json.loads(ws.recv())
            return data if isinstance(data, dict) else None
        except (websocket.WebSocketTimeoutException, json.JSONDecodeError):
            return None

    def _send_cancel(ws: websocket.WebSocket, action_name: str, goal_id: str) -> None:
        try:
            ws.send(json.dumps({"op": "cancel_action_goal", "id": goal_id, "action": action_name}))
        except Exception:
            pass

    def _reap() -> None:
        """Close the socket of each goal that finished after its call returned."""
        with ws_manager.goals_lock:
            _reap_locked()

    def _reap_locked() -> None:
        for goal_id, goal in list(running.items()):
            if goal["attended"]:
                continue
            try:
                for _ in range(500):  # feedback queued since the call returned
                    msg = _next(goal["ws"], 0.01)
                    if msg is None:
                        break
                    if msg.get("op") == "action_result":
                        raise EOFError
            except Exception:
                running.pop(goal_id, None)
                goal["ws"].close()

    @mcp.tool(
        description=(
            "Send a goal to a ROS 2 action server and wait up to `timeout` seconds (default "
            "ROS_DEFAULT_TIMEOUT) for its result.\n"
            "A goal still running at the timeout keeps running: the answer carries its goal_id "
            "and last feedback, and cancel_action_goal(goal_id) stops it.\n"
            "Example - rotate turtlesim to 1.57 rad:\n"
            "send_action_goal('/turtle1/rotate_absolute', 'turtlesim/action/RotateAbsolute', "
            "{'theta': 1.57}, timeout=10)"
        ),
        annotations=ToolAnnotations(title="Send Action Goal", destructiveHint=True),
    )
    async def send_action_goal(
        action_name: str,
        action_type: str,
        goal: dict,
        timeout: Annotated[float, Field(ge=0)] | None = None,
        ctx: Context | None = None,
    ) -> dict:
        if timeout is None:
            timeout = ws_manager.default_timeout
        goal_id = f"goal_{uuid.uuid4().hex[:12]}"
        _reap()
        try:
            ws = await asyncio.to_thread(ws_manager.open)
            ws.send(
                json.dumps(
                    {
                        "op": "send_action_goal",
                        "id": goal_id,
                        "action": action_name,
                        "action_type": action_type,
                        "args": goal,
                        "feedback": True,
                    }
                )
            )
        except Exception as e:
            return {"error": f"Failed to send action goal: {e}"}

        # Registered from the start, so stop_robots reaches a goal this call is waiting on.
        entry = running[goal_id] = {"action": action_name, "ws": ws, "attended": True}
        feedback, feedback_count, left_running, closing = None, 0, False, None
        end = time.monotonic() + timeout
        try:
            while (remaining := end - time.monotonic()) > 0:
                msg = await asyncio.to_thread(_next, ws, min(remaining, 0.5))
                if not msg:
                    continue
                if msg.get("op") == "action_result":
                    return {
                        "success": bool(msg.get("result", True)),
                        "goal_id": goal_id,
                        "status": ACTION_STATUS_MAP.get(msg.get("status"), msg.get("status")),
                        "result": msg.get("values", {}),
                    }
                if msg.get("op") == "action_feedback":
                    feedback, feedback_count = msg.get("values", {}), feedback_count + 1
                    if ctx:
                        await ctx.report_progress(
                            progress=feedback_count, total=None, message=str(feedback)[:100]
                        )
            left_running = True
        except asyncio.CancelledError:
            # The client gave up on the call: nobody holds the goal_id, so the goal ends too.
            _send_cancel(ws, action_name, goal_id)
            closing = threading.Timer(0.2, ws.close)  # after rosbridge has read the cancel
            raise
        except Exception as e:
            return {"error": f"Lost the connection to rosbridge: {e}", "goal_id": goal_id}
        finally:
            if left_running:
                entry["attended"] = False
            else:
                running.pop(goal_id, None)
                closing.start() if closing else ws.close()

        return {
            "success": False,
            "goal_id": goal_id,
            "status": "STATUS_EXECUTING",
            "last_feedback": feedback,
            "note": f"No result within {timeout} s; the goal is still running. "
            f"cancel_action_goal('{action_name}', '{goal_id}') stops it.",
        }

    @mcp.tool(
        description=(
            "Cancel a goal that send_action_goal left running, by the goal_id it returned, and "
            "report how the goal ended.\n"
            "Example:\ncancel_action_goal('/turtle1/rotate_absolute', 'goal_21acd4863f0a')"
        ),
        annotations=ToolAnnotations(title="Cancel Action Goal", destructiveHint=True),
    )
    def cancel_action_goal(action_name: str, goal_id: str) -> dict:
        with ws_manager.goals_lock:
            _reap_locked()
            goal = running.get(goal_id)
            if goal and not goal["attended"]:
                running.pop(goal_id, None)
        if goal is None:
            return {
                "error": f"No running goal {goal_id} was sent by this server (it may have "
                "finished). Only a goal sent by send_action_goal can be cancelled.",
                "running_goals": sorted(running),
            }
        ws = goal["ws"]
        if goal["attended"]:
            # send_action_goal is still reading this socket and will return the result.
            _send_cancel(ws, goal["action"], goal_id)
            return {
                "goal_id": goal_id,
                "status": "cancel sent; send_action_goal returns the result",
            }
        try:
            ws.send(
                json.dumps({"op": "cancel_action_goal", "id": goal_id, "action": goal["action"]})
            )
            end = time.monotonic() + 3.0
            while (remaining := end - time.monotonic()) > 0:
                msg = _next(ws, remaining)
                if msg and msg.get("op") == "action_result":
                    return {
                        "goal_id": goal_id,
                        "status": ACTION_STATUS_MAP.get(msg.get("status"), msg.get("status")),
                        "result": msg.get("values", {}),
                    }
            return {"goal_id": goal_id, "status": "cancel sent; no result within 3 s"}
        except Exception as e:
            return {"error": f"Failed to cancel: {e}", "goal_id": goal_id}
        finally:
            ws.close()
