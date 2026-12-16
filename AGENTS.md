# ROS MCP Server

## Commands

- Run server: `uv run server.py`
- Add to Claude (local): `make configure`
- Test: `uv run --extra dev pytest test` (a fake rosbridge in `test/conftest.py`, no ROS needed)
- Live rosbridge + turtlesim in one container, without `docker compose`: `cd docker && docker run -d -p 9090:9090 -v "$PWD/launch_rosbridge.launch.py:/rb.py:ro" -v "$PWD/launch_turtlesim.launch.py:/ts.py:ro" ghcr.io/jonasneves/ros-mcp/turtlesim bash -c 'ros2 launch /ts.py & ros2 launch /rb.py'`

## Architecture

Tools are registered in `src/ros_mcp/tools/`, one file per domain (topics, services, nodes, tf, etc.), and wired up by `register_all_tools` in `src/ros_mcp/tools/__init__.py`.

Sync tools share one rosbridge socket (`WebSocketManager`), opened per call, and run one at a time in a worker thread. A tool that must answer while another runs (`stop_robots`), or whose rosbridge state must outlive the call (`send_action_goal`: a goal can only be cancelled on the connection that sent it), is `async` and opens its own socket with `ws_manager.open()`.

rosbridge facts measured on Jazzy (2026-12-15), which the code depends on:

- It sends no status message for a rejected advertise or publish, so `publish_problem` checks the type and fields first.
- A receive timeout must not close the socket: the subscriptions on it are lost. A late answer can therefore arrive during the next request, so `request()` matches answers by id.
- Calling `/rosapi/action_type` crashes the rosapi node. An action's type is matched by name from `/rosapi/interfaces`.
- A late subscriber does get the latched `/tf_static`.

## Tool conventions

- `readOnlyHint=True` for read-only tools, `destructiveHint=True` for anything that publishes or mutates state. Never neither: `ROS_MCP_READONLY` keeps a tool by its annotation, and a test fails on a tool with no hint
- Tool descriptions must include units and a concrete example call
- Motion tools re-send their velocity every 0.1 s (`_hold`; base controllers drop a command they stop hearing), send a zero-velocity stop as their last action, and end when `ws_manager.stopped()` (set by `stop_robots`)
- Use `turn_by_angle` / `move_by_distance` for rotation and straight-line motion — do not use `publish_for_durations` for these; it requires the caller to compute `duration = angle_rad / angular_velocity` and is error-prone

## Simulator cmd_vel topics

The bundled setup runs 3 namespaced turtlesim instances (`ts1`, `ts2`, `ts3`):

| Instance   | Topic                    | Message type          |
|------------|--------------------------|-----------------------|
| turtlesim1 | `/ts1/turtle1/cmd_vel`   | `geometry_msgs/Twist` |
| turtlesim2 | `/ts2/turtle1/cmd_vel`   | `geometry_msgs/Twist` |
| turtlesim3 | `/ts3/turtle1/cmd_vel`   | `geometry_msgs/Twist` |

## Docker / DDS networking

All containers must use the same DDS middleware. The rosbridge container requires `RMW_IMPLEMENTATION=rmw_cyclonedds_cpp` in `docker-compose.yml` — without it, rosbridge defaults to FastDDS and cannot discover topics from the simulator containers (which use CycloneDDS via `entrypoint.sh`).

`cyclonedds.xml` is baked into images via `COPY`, so changes require `docker compose build` before `--force-recreate`.

## Isaac Sim

Isaac Sim uses FastDDS (ROS 2 default). The turtlesim setup forces CycloneDDS on rosbridge — do not reuse that compose file for Isaac Sim.

`docker/docker-compose.isaac-sim.yml` starts rosbridge with:
- `network_mode: host` — sees Isaac Sim DDS multicast
- No `RMW_IMPLEMENTATION` — falls back to FastDDS, matching Isaac Sim

The MCP server runs separately: `ROSBRIDGE_IP=127.0.0.1 make server-http`.

### Nova Carter topics

| Topic | Type | Notes |
|---|---|---|
| `/cmd_vel` | `geometry_msgs/Twist` | Motion control |
| `/odom` | `nav_msgs/Odometry` | Wheel odometry |
| `/scan` | `sensor_msgs/LaserScan` | 2D lidar |
| `/front_3d_lidar/lidar_points` | `sensor_msgs/PointCloud2` | 3D lidar |
| `/front_stereo_camera/left/image_raw` | `sensor_msgs/Image` | Left stereo camera |
| `/chassis_imu` | `sensor_msgs/Imu` | IMU |

## WebMCP dashboard

Source in `dashboard/`. Build: `cd dashboard && node build.mjs`. Deploy: `make deploy-webmcp`.

**The dashboard has its own parallel JS implementation of 20 of the tools** (`TOOLS` in `dashboard/ros-webmcp.js`). A fix to one of those in `src/ros_mcp/tools/` must also be applied to its handler in `ros-webmcp.js`, then rebuilt and redeployed. Not mirrored: an image topic returned as a picture, and the subscribe tools' optional `msg_type`, `queue_length`, `throttle_rate_ms` and `rate_hz`. The user interacts with ROS via the deployed dashboard at https://ros-mcp.github.io — not via the Python server directly. That is a short-URL redirect served from the `ros-mcp/ros-mcp.github.io` repo; it points at this repo's own Pages deploy at https://jonasneves.com/ros-mcp/. Debug against that canonical URL.

### Never statically import a third-party URL

`ros-webmcp.js` is loaded as `type="module"`. A failed top-level `import` aborts the whole module, so the static HTML still paints while every listener, the rosbridge connect, and WebMCP tool registration are silently dead — the page looks fine and does nothing. Load remote modules on demand inside the handler that needs them (`await import(AUTH_MODULE_URL)`), so a moved host degrades one feature instead of the app. A green build does not catch this, so `deploy.yml` gates on the remote URLs still resolving. (2026-07-31: `neevs.io` was renamed to `neves.cloud` and the old path 404'd — Pages deploys stayed green for months while the live page was dead.)
