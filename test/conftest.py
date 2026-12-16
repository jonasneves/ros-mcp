import asyncio
import json
import threading
import time

import pytest
from fastmcp import Client, FastMCP
from websockets.sync.server import serve

from ros_mcp.server import init_server

TYPEDEFS = {
    "geometry_msgs/Twist": [
        {
            "type": "geometry_msgs/Twist",
            "fieldnames": ["linear", "angular"],
            "fieldtypes": ["geometry_msgs/Vector3", "geometry_msgs/Vector3"],
        },
        {
            "type": "geometry_msgs/Vector3",
            "fieldnames": ["x", "y", "z"],
            "fieldtypes": ["float64", "float64", "float64"],
        },
    ],
    "std_msgs/String": [
        {"type": "std_msgs/String", "fieldnames": ["data"], "fieldtypes": ["string"]}
    ],
}


class FakeRosbridge:
    """A rosbridge that records what each connection sent and plays scripted topics.

    `topics` maps a topic to [(delay in seconds after subscribe, msg)].
    """

    def __init__(self):
        self.received: list[tuple[int, dict]] = []  # (connection number, message)
        self.topics: dict[str, list[tuple[float, dict]]] = {}
        self.topic_types = {"/cmd_vel": "geometry_msgs/msg/Twist"}
        self._connections = 0
        self._server = serve(self._handle, "127.0.0.1", 0)
        self.port = self._server.socket.getsockname()[1]
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def ops(self, op: str) -> list[dict]:
        return [m for _, m in self.received if m.get("op") == op]

    def _play(self, ws, topic):
        for delay, msg in self.topics.get(topic, []):
            time.sleep(delay)
            try:
                ws.send(json.dumps({"op": "publish", "topic": topic, "msg": msg}))
            except Exception:
                return

    def _handle(self, ws):
        self._connections += 1
        number = self._connections
        for raw in ws:
            m = json.loads(raw)
            self.received.append((number, m))
            op = m.get("op")
            if op == "subscribe":
                threading.Thread(target=self._play, args=(ws, m["topic"]), daemon=True).start()
            elif op == "call_service":
                name, args = m["service"].removeprefix("/rosapi/"), m.get("args", {})
                values = {
                    "topics": {
                        "topics": list(self.topic_types),
                        "types": list(self.topic_types.values()),
                    },
                    "topic_type": {"type": self.topic_types.get(args.get("topic"), "")},
                    "message_details": {
                        "typedefs": TYPEDEFS.get(args.get("type", "").replace("/msg/", "/"), [])
                    },
                }.get(name, {})
                ws.send(
                    json.dumps(
                        {
                            "op": "service_response",
                            "id": m.get("id"),  # rosbridge echoes the request's id
                            "service": m["service"],
                            "values": values,
                            "result": True,
                        }
                    )
                )
            elif op == "cancel_action_goal":
                ws.send(
                    json.dumps(
                        {
                            "op": "action_result",
                            "id": m["id"],
                            "status": 5,
                            "values": {},
                            "result": True,
                        }
                    )
                )

    def close(self):
        self._server.shutdown()


@pytest.fixture
def ros(monkeypatch):
    fake = FakeRosbridge()
    monkeypatch.setenv("ROSBRIDGE_IP", "127.0.0.1")
    monkeypatch.setenv("ROSBRIDGE_PORT", str(fake.port))
    monkeypatch.setenv("ROS_DEFAULT_TIMEOUT", "2.0")
    yield fake
    fake.close()


@pytest.fixture
def call(ros):
    """call(tool, **arguments) -> the tool's CallToolResult, on a fresh server."""

    def run(tool, **arguments):
        async def go():
            mcp = FastMCP("test")
            init_server(mcp)
            async with Client(mcp) as client:
                return await client.call_tool(tool, arguments, raise_on_error=False)

        return asyncio.run(go())

    return run
