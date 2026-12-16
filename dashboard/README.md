# ROS WebMCP dashboard

A static page that connects to rosbridge from the browser ([roslibjs](https://github.com/RobotWebTools/roslibjs)), with no server of its own. Live at [ros-mcp.github.io](https://ros-mcp.github.io).

- **Browse** topics, nodes and services. Opening a topic shows it live with its rate; an image topic shows the picture, a `geometry_msgs/Twist` topic gets a drive pad (hold a button, an arrow key or W A S D).
- **Stop**, in the top bar while connected, ends every motion the page is running and sends a zero velocity to each `cmd_vel` topic.
- **Tools for agents.** The page registers its tools with the browser through WebMCP (`document.modelContext`, Chrome 152 or later with WebMCP enabled), so a browser agent can call them. The tool log shows each call and its result.
- **AI chat.** The agent runs on your machine through [termd](https://jonasneves.com/termd/) and its bridge extension, and calls back into the page for each tool. No API key is typed into the page.
- **Python server tools.** Give the page the URL of a running `ros-mcp` HTTP server (settings) and the chat and WebMCP use its tools in place of the page's own.

The page implements 20 of the Python server's tools in JavaScript (`TOOLS` in `ros-webmcp.js`): connection, topics, motion and stop, services, nodes, URDF and joint states. Transforms, actions and parameters are in the Python server only, and so is returning an image topic to the model as a picture.

A page served over `https` can open `ws://localhost` but no other `ws://` address, so to reach a robot elsewhere on the network, serve the dashboard locally (below) or put rosbridge behind `wss://`.

## Run locally

```bash
make robots                                   # simulators + rosbridge on ws://localhost:9090
cd dashboard && python3 -m http.server 8000   # open http://localhost:8000
```

`node build.mjs` writes the minified, content-hashed copy that GitHub Pages serves to `dist/`. A push to `main` that touches `dashboard/` deploys it.
