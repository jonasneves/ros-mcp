# ros-mcp

[![Check](https://github.com/jonasneves/ros-mcp/actions/workflows/check.yml/badge.svg)](https://github.com/jonasneves/ros-mcp/actions/workflows/check.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE)

An MCP server that lets an AI agent inspect and drive a ROS robot. It reaches the robot over the [rosbridge](https://github.com/RobotWebTools/rosbridge_suite) WebSocket, so nothing is installed on the robot beyond rosbridge and the server runs on any machine that can reach it. Built and tested against ROS 2 Jazzy.

```
MCP client ──stdio / HTTP / relay──▶ ros-mcp ──ws :9090──▶ rosbridge ──▶ ROS graph
```

A [browser dashboard](dashboard/) offers 20 of the tools from a web page, with no server: [ros-mcp.github.io](https://ros-mcp.github.io).

## Run

The robot side needs rosbridge: `ros2 launch rosbridge_server rosbridge_websocket_launch.xml` (port 9090). No robot? From a clone of this repo, `make turtlesim` starts three simulated ones (needs Docker Compose).

**Claude Code**

```bash
claude mcp add ros-mcp -e ROSBRIDGE_IP=<robot-ip> -- uvx --from git+https://github.com/jonasneves/ros-mcp ros-mcp
```

**Claude Desktop, Cursor, any stdio client**

```json
{ "mcpServers": { "ros-mcp": {
    "command": "uvx",
    "args": ["--from", "git+https://github.com/jonasneves/ros-mcp", "ros-mcp"],
    "env": { "ROSBRIDGE_IP": "<robot-ip>" } } } }
```

**HTTP** (`http://<host>:9000/mcp`): add `--transport http --host 0.0.0.0 --port 9000`. There is no sign-in on this transport, so anyone who can reach the port can move the robot. It answers to an IP address or `localhost`; to reach it by hostname, name the host in `ROS_MCP_ALLOWED_HOSTS`.

**claude.ai, or any client on another network**: `--transport relay` (below).

From a clone, `make configure` adds the server to Claude Code and `make server-http` starts it on port 9000 of every network interface.

## Tools

| Group | Tools |
|---|---|
| Connection | `connect_to_robot`, `ping_robot`, `detect_ros_version` |
| Topics | `get_topics`, `get_topic_type`, `get_topic_details`, `get_message_details`, `subscribe_once`, `subscribe_for_duration`, `publish_once`, `publish_for_durations` |
| Motion | `turn_by_angle`, `move_by_distance`, `move_robots`, `stop_robots`, `get_connected_robots` |
| Transforms | `get_tf_tree`, `lookup_transform` |
| Services | `get_services`, `get_service_type`, `get_service_details`, `call_service` |
| Nodes | `get_nodes`, `get_node_details` |
| Actions | `get_actions`, `get_action_details`, `send_action_goal`, `get_action_status`, `cancel_action_goal` |
| Parameters | `get_parameters`, `get_parameter`, `get_parameter_details`, `has_parameter`, `set_parameter`, `delete_parameter` |
| Robot | `get_robot_description`, `get_joint_states`, `get_verified_robots_list`, `get_verified_robot_spec` |

Each tool's description carries its units and an example call; an MCP client shows them.

What the tools do that a thin rosbridge wrapper does not:

- **Motion holds its velocity.** A base controller drops a command it stops hearing (turtlesim after 1 s, `diff_drive_controller` after 0.5 s), so the motion tools re-send the velocity at 10 Hz and end with a zero velocity, also when the call fails. `stop_robots` ends a motion that is still running or waiting its turn, and cancels action goals.
- **A bad publish is an error.** ROS 2 rosbridge logs a wrong message type or field name on the robot and tells the client nothing. Publishes are checked against the type definition first, and the error names the field.
- **A camera topic returns a picture.** `subscribe_once` on a `sensor_msgs/Image` or `CompressedImage` returns the image to the model, and long arrays and strings (scans, point clouds, maps) are cut to their head and length unless asked for whole.
- **Transforms are composed for you.** `lookup_transform` gives the pose of one frame in another from `/tf` and `/tf_static`.
- **A goal that outlives its call can still be cancelled.** `send_action_goal` returns at its timeout with the goal still running, and `cancel_action_goal` stops it.

## Configuration

| Variable | Default | Description |
|---|---|---|
| `ROSBRIDGE_IP` | `127.0.0.1` | rosbridge host |
| `ROSBRIDGE_PORT` | `9090` | rosbridge port |
| `ROS_DEFAULT_TIMEOUT` | `5.0` | Seconds a tool waits for rosbridge |
| `ROS_MCP_READONLY` | unset | `1` registers only the tools that cannot change the robot: no publish, motion, service call, action goal or parameter write |
| `ROS_MCP_CORS_ORIGINS` | unset | Extra web origins, comma-separated, allowed to call the HTTP transport from a browser. The dashboard's origin and `localhost` are always allowed; no other page is |
| `ROS_MCP_ALLOWED_HOSTS` | unset | Extra hostnames, comma-separated, the HTTP transport answers to. By default it answers to `localhost` and IP addresses only, which blocks DNS rebinding |
| `ROS_MCP_RELAY_ALLOW` | unset | GitHub logins, comma-separated, that may use `--transport relay`; required by it |

`--transport relay` reaches this server from claude.ai, Cursor or VS Code through the author's MCP relay (`relay.site-mcp.com`), with no public host or tunnel, and prints the address to add. The tools move a robot, so the relay answers only a caller signed in with GitHub as one of `ROS_MCP_RELAY_ALLOW`. The host's key is `~/.config/ros-mcp/relay.key`; delete it to rotate.

## Simulators

| Command | Starts |
|---|---|
| `make turtlesim` | Three turtlesim instances (`ts1`, `ts2`, `ts3`, viewable at `localhost:8080`–`8082/vnc.html`), rosbridge on `:9090`, and this server on `localhost:9000/mcp` |
| `make robots` | The same without the server, for the dashboard |
| `make isaac-sim` | rosbridge for Isaac Sim (Linux, NVIDIA GPU, ROS 2 Bridge extension on); then `make server-http` |

## Development

```bash
uv run --extra dev pytest test   # runs against a fake rosbridge, no ROS needed
uvx ruff check . && uvx ruff format --check .
```

Derived from [robotmcp/ros-mcp-server](https://github.com/robotmcp/ros-mcp-server) 3.0.1 (Apache 2.0); the PyPI package `ros-mcp` is that project's, not this one.

## License

Apache 2.0. See [LICENSE](LICENSE).
