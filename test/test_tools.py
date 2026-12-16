import asyncio
import base64

from fastmcp import Client, FastMCP

from ros_mcp.server import init_server, is_read_only
from ros_mcp.tools.tf import frames_from, lookup
from ros_mcp.utils.websocket import image_jpeg, shrink


def test_a_topic_slower_than_the_receive_poll_still_delivers(ros, call):
    # The subscription used to be dropped by the first 0.5 s without a message.
    ros.topics["/slow"] = [(0.9, {"data": "late"})]
    assert call("subscribe_once", topic="/slow").data == {"msg": {"data": "late"}}


def test_subscribe_for_duration_measures_the_rate(ros, call):
    ros.topics["/fast"] = [(0.1, {"data": str(i)}) for i in range(6)]
    result = call("subscribe_for_duration", topic="/fast", duration=1.5).structured_content
    assert result["collected_count"] == 6
    assert 8 < result["rate_hz"] < 12


def test_motion_refreshes_the_velocity_and_ends_with_a_stop(ros, call):
    # One publish is not enough: base controllers drop a command they stop hearing.
    result = call(
        "move_by_distance",
        cmd_vel_topic="/cmd_vel",
        msg_type="geometry_msgs/msg/Twist",
        distance_m=-0.5,
        linear_velocity=1.0,
    )
    assert result.data["success"]
    sent = [m["msg"]["linear"]["x"] for m in ros.ops("publish")]
    assert sent[-1] == 0.0
    assert len(sent) >= 5 and set(sent[:-1]) == {-1.0}
    assert [m["op"] for _, m in ros.received][-1] == "unadvertise"


def test_move_robots_stops_every_robot(ros, call):
    ros.topic_types["/b/cmd_vel"] = "geometry_msgs/msg/Twist"
    robots = [
        {"cmd_vel_topic": t, "msg_type": "geometry_msgs/msg/Twist", "linear_x": 1.0}
        for t in ("/cmd_vel", "/b/cmd_vel")
    ]
    assert call("move_robots", robots=robots, duration=0.2).data["success"]
    last = {m["topic"]: m["msg"]["linear"]["x"] for m in ros.ops("publish")}
    assert last == {"/cmd_vel": 0.0, "/b/cmd_vel": 0.0}


def test_publish_names_a_wrong_field_instead_of_reporting_success(ros, call):
    # ROS 2 rosbridge logs a bad field on the robot and tells the client nothing.
    result = call(
        "publish_once",
        topic="/cmd_vel",
        msg_type="geometry_msgs/Twist",
        msg={"linear": {"forward": 1.0}},
    )
    assert "no field 'linear.forward'" in result.data["error"]
    assert not ros.ops("publish")


def test_publish_names_a_type_the_topic_does_not_carry(ros, call):
    result = call(
        "turn_by_angle",
        cmd_vel_topic="/cmd_vel",
        msg_type="geometry_msgs/msg/TwistStamped",
        angle_deg=90,
    )
    assert "carries geometry_msgs/msg/Twist" in result.data["error"]
    assert not ros.ops("publish")


def test_publish_for_durations_at_a_rate(ros, call):
    result = call(
        "publish_for_durations",
        topic="/cmd_vel",
        msg_type="geometry_msgs/msg/Twist",
        messages=[{"linear": {"x": 0.5}}, {"linear": {"x": 0.0}}],
        durations=[0.5, 0],
        rate_hz=10,
    )
    assert result.data["success"]
    sent = [m["msg"]["linear"]["x"] for m in ros.ops("publish")]
    assert sent[-1] == 0.0 and 4 <= sent.count(0.5) <= 7


def test_a_goal_left_running_is_cancelled_on_the_connection_that_sent_it(ros):
    # rosbridge can only cancel a goal on the connection it arrived on.
    async def go():
        mcp = FastMCP("test")
        init_server(mcp)
        async with Client(mcp) as client:
            sent = await client.call_tool(
                "send_action_goal",
                {
                    "action_name": "/rotate",
                    "action_type": "pkg/action/Rotate",
                    "goal": {"theta": 1.0},
                    "timeout": 0.3,
                },
            )
            assert sent.data["status"] == "STATUS_EXECUTING"
            return await client.call_tool(
                "cancel_action_goal", {"action_name": "/rotate", "goal_id": sent.data["goal_id"]}
            )

    assert asyncio.run(go()).data["status"] == "STATUS_CANCELED"
    by_op = {m["op"]: number for number, m in ros.received}
    assert by_op["send_action_goal"] == by_op["cancel_action_goal"]


def test_an_image_comes_back_as_a_picture(ros, call):
    pixels = bytes([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255])
    ros.topics["/camera"] = [
        (
            0.0,
            {
                "height": 2,
                "width": 2,
                "encoding": "rgb8",
                "step": 6,
                "is_bigendian": 0,
                "data": base64.b64encode(pixels).decode(),
            },
        )
    ]
    result = call("subscribe_once", topic="/camera")
    assert [c.type for c in result.content] == ["text", "image"]
    assert "data" not in result.structured_content["msg"]


def test_depth_and_padded_rows_decode():
    depth = {
        "height": 1,
        "width": 2,
        "encoding": "32FC1",
        "step": 12,
        "is_bigendian": 0,
        "data": base64.b64encode(b"\x00\x00\x80\x3f\x00\x00\x00\x40" + b"\x00" * 4).decode(),
    }
    assert image_jpeg(depth)[:2] == b"\xff\xd8"


def test_shrink_cuts_long_arrays_and_keeps_short_ones():
    assert shrink({"ranges": [1.0] * 5, "name": "scan"}, 3) == {
        "ranges": {"length": 5, "head": [1.0, 1.0, 1.0]},
        "name": "scan",
    }
    assert shrink({"ranges": [1.0] * 5}, 0) == {"ranges": [1.0] * 5}


def _tf(parent, child, x=0.0, yaw_quarter_turns=0):
    z, w = [(0.0, 1.0), (0.7071068, 0.7071068)][yaw_quarter_turns]
    return {
        "header": {"frame_id": parent},
        "child_frame_id": child,
        "transform": {
            "translation": {"x": x, "y": 0.0, "z": 0.0},
            "rotation": {"x": 0.0, "y": 0.0, "z": z, "w": w},
        },
    }


def test_lookup_composes_up_and_down_the_tree():
    frames = frames_from(
        [
            (0.0, "/tf", {"transforms": [_tf("odom", "base_link", x=3.0, yaw_quarter_turns=1)]}),
            (
                0.0,
                "/tf_static",
                {
                    "transforms": [
                        _tf("base_link", "lidar", x=1.0),
                        _tf("base_link", "camera", x=-1.0),
                    ]
                },
            ),
        ]
    )
    (x, y, _), _ = lookup(frames, "odom", "lidar")  # 1 m ahead of a base that faces +y
    assert (round(x, 3), round(y, 3)) == (3.0, 1.0)
    (x, y, _), _ = lookup(frames, "camera", "lidar")  # siblings, through base_link
    assert (round(x, 3), round(y, 3)) == (2.0, 0.0)
    assert (
        lookup(
            frames_from([(0.0, "/tf", {"transforms": [_tf("a", "b"), _tf("c", "d")]})]), "b", "d"
        )
        is None
    )


def _tools(monkeypatch, read_only):
    monkeypatch.setenv("ROS_MCP_READONLY", "1" if read_only else "")
    mcp = FastMCP("test")
    init_server(mcp)
    return asyncio.run(mcp.get_tools())  # {name: tool}


def test_every_tool_says_whether_it_can_change_the_robot(monkeypatch):
    # Read-only mode keeps a tool by its annotation, so one with neither hint is a hole.
    for name, tool in _tools(monkeypatch, read_only=False).items():
        a = tool.annotations
        assert a.readOnlyHint is True or a.destructiveHint is not None, name


def test_read_only_mode_registers_no_tool_that_can_change_the_robot(monkeypatch):
    names = set(_tools(monkeypatch, read_only=True))
    assert {"subscribe_once", "get_tf_tree", "connect_to_robot"} <= names
    assert not names & {
        "publish_once",
        "move_by_distance",
        "call_service",
        "set_parameter",
        "send_action_goal",
        "delete_parameter",
    }
    assert all(is_read_only(t.annotations) for t in _tools(monkeypatch, read_only=True).values())


def test_a_robot_spec_name_cannot_leave_the_specs_directory(ros, call, tmp_path):
    (tmp_path / "secret.yaml").write_text("type: x\nprompts: SECRET\n")
    import os

    from ros_mcp.utils import config

    name = os.path.relpath(tmp_path / "secret", config._ROBOTS_DIR)
    assert "SECRET" not in str(call("get_verified_robot_spec", name=name).data)
    assert "nova_carter" in call("get_verified_robot_spec", name="nova_carter").data["robot_config"]


def test_http_answers_the_dashboard_and_localhost_only():
    from starlette.testclient import TestClient

    from ros_mcp.server import _HTTP_MIDDLEWARE

    preflight = {"Access-Control-Request-Method": "POST"}
    with TestClient(FastMCP("test").http_app(middleware=_HTTP_MIDDLEWARE)) as client:

        def allowed(origin):
            r = client.options("/mcp", headers={**preflight, "Origin": origin, "Host": "localhost"})
            return r.headers.get("access-control-allow-origin")

        assert allowed("https://jonasneves.com") == "https://jonasneves.com"
        assert allowed("http://localhost:8080") == "http://localhost:8080"
        assert allowed("https://evil.example") is None
        assert client.post("/mcp", headers={"Host": "192.168.1.20:9000"}).status_code != 421
        # DNS rebinding: a hostile name pointed at this machine
        assert client.post("/mcp", headers={"Host": "evil.example:9000"}).status_code == 421


def test_stop_robots_ends_a_motion_in_progress(ros):
    async def go():
        mcp = FastMCP("test")
        init_server(mcp)
        async with Client(mcp) as client:
            moving = asyncio.create_task(
                client.call_tool(
                    "move_by_distance",
                    {
                        "cmd_vel_topic": "/cmd_vel",
                        "msg_type": "geometry_msgs/msg/Twist",
                        "distance_m": 10.0,
                        "linear_velocity": 1.0,
                    },
                    raise_on_error=False,
                )
            )
            await asyncio.sleep(0.5)
            stop = await client.call_tool("stop_robots", {})
            return (await asyncio.wait_for(moving, 3)).data, stop.data

    moved, stopped = asyncio.run(go())
    assert moved == {"error": "Stopped by stop_robots"}
    assert stopped["stopped_topics"] == ["/cmd_vel"]
    assert ros.ops("publish")[-1]["msg"]["linear"]["x"] == 0.0


def test_a_motion_queued_behind_another_does_not_start_after_a_stop(ros):
    async def go():
        mcp = FastMCP("test")
        init_server(mcp)
        move = {
            "cmd_vel_topic": "/cmd_vel",
            "msg_type": "geometry_msgs/msg/Twist",
            "distance_m": 10.0,
            "linear_velocity": 1.0,
        }
        async with Client(mcp) as client:
            first = asyncio.create_task(
                client.call_tool("move_by_distance", move, raise_on_error=False)
            )
            await asyncio.sleep(0.3)
            second = asyncio.create_task(
                client.call_tool("move_by_distance", move, raise_on_error=False)
            )
            await asyncio.sleep(0.2)
            await client.call_tool("stop_robots", {})
            return [(await asyncio.wait_for(t, 3)).data for t in (first, second)]

    assert asyncio.run(go()) == [{"error": "Stopped by stop_robots"}] * 2
    assert ros.ops("publish")[-1]["msg"]["linear"]["x"] == 0.0


def test_stop_robots_cancels_a_goal_still_being_waited_on(ros):
    async def go():
        mcp = FastMCP("test")
        init_server(mcp)
        async with Client(mcp) as client:
            goal = asyncio.create_task(
                client.call_tool(
                    "send_action_goal",
                    {
                        "action_name": "/rotate",
                        "action_type": "turtlesim/action/RotateAbsolute",
                        "goal": {"theta": 1.0},
                        "timeout": 20,
                    },
                    raise_on_error=False,
                )
            )
            await asyncio.sleep(0.4)
            stop = await client.call_tool("stop_robots", {})
            return (await asyncio.wait_for(goal, 3)).data, stop.data

    result, stop = asyncio.run(go())
    assert result["status"] == "STATUS_CANCELED"
    assert stop["cancelled_goals"] == [result["goal_id"]]


def test_a_late_answer_is_not_taken_for_the_next_request(ros):
    from ros_mcp.utils.websocket import WebSocketManager

    ws = WebSocketManager("127.0.0.1", ros.port, default_timeout=1.0)
    with ws:
        ws.send({"op": "call_service", "service": "/rosapi/topics", "args": {}, "id": "stale"})
        assert "type" in ws.rosapi("topic_type", {"topic": "/cmd_vel"})


def test_a_cancelled_call_keeps_its_turn_until_its_thread_returns(ros):
    """A client that gives up must not let the next tool onto the socket still in use."""
    import anyio

    async def go():
        mcp = FastMCP("test")
        init_server(mcp)
        tools = await mcp.get_tools()
        move = {
            "cmd_vel_topic": "/cmd_vel",
            "msg_type": "geometry_msgs/msg/Twist",
            "distance_m": 10.0,
            "linear_velocity": 1.0,
        }
        with anyio.move_on_after(0.4):  # how the MCP library cancels a request
            await tools["move_by_distance"].fn(**move)
        return await tools["get_topics"].fn()

    assert "/cmd_vel" in str(asyncio.run(go()))
    publishes = ros.ops("publish")
    assert publishes[-1]["msg"]["linear"]["x"] == 0.0
    assert len({n for n, m in ros.received if m.get("op") == "publish"}) == 1
