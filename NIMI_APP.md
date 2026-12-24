# Node-RED

Node-RED is a low-code visual programming tool for wiring together hardware devices, local services, APIs, and event-driven automation workflows. This desktop edition embeds the full Node-RED runtime and visual flow editor locally, paired with an on-demand Nimi **AI Flow Architect**.

## What You Can Do

- **Wire event-driven flows visually**: Drag nodes from the palette (Inject, HTTP Request, Function, Switch, Change, MQTT, WebSocket, File, Debug, and more), connect wires on the canvas, and click **Deploy** to run flows live.
- **Inspect live messages in real time**: Trigger inject nodes and watch structured payloads stream directly into the Debug sidebar.
- **Generate flows from natural language (on demand)**: Open the **Flow Architect** drawer in the bottom-right corner, describe an automation in plain language, inspect the generated and validated Node-RED flow JSON, and deploy it as a new live tab in one click.
- **Explain active flows**: Switch to **Explain Active Flows** inside the Flow Architect drawer to read your current Node-RED tabs and summarize what each node chain does.

## First Steps

1. Launch Node-RED — it starts a local Node-RED runtime automatically inside your Nimi host profile with a pre-wired **Welcome Flow** (`Trigger Heartbeat` → `Format Event Summary` → `Debug Output`) and no login wall.
2. Click the blue button on the left side of the **Trigger Heartbeat** node and open the Debug sidebar (bug icon on the right) to see live output immediately.
3. Click the **Flow Architect** button in the bottom-right corner whenever you want to generate a new flow tab or inspect existing flows with AI.
4. When you click **Generate Flow** or **Explain Active Flows**, select a Nimi `text.generate` model in the **AI Flow Architect** model pill or connect your Nimi Runtime if prompted.

## Configuration & Model Slot

- **AI Flow Architect (`architect`)**: Uses your configured Nimi `text.generate` model only when you click **Generate Flow** or **Explain Active Flows**. Node-RED never invokes AI automatically on startup.
- **Editable Flow JSON**: Generated flows are validated before deployment (ensuring valid node types, coordinates, and unique wire IDs) and can be edited in the JSON preview box before clicking **Deploy Flow to Node-RED**.

## Data & Privacy

- **App-owned local storage**: Your flows (`flows.json`), encrypted node credentials, runtime settings, and workspace preferences stay inside `node-red-data/` in your Nimi-assigned Electron profile directory on this computer.
- **Loopback-only runtime**: The embedded Node-RED server binds exclusively to `127.0.0.1` on an ephemeral local port with origin and frame-ancestor protection.
- **Outbound requests from user flows**: Flows you create (such as HTTP Request, MQTT, or Palette Manager installs) connect directly to the endpoints you configure.
- **No telemetry**: Node-RED telemetry and update notifications are locked off.

## Limitations

- Flows run while the Node-RED application window is open; closing the application cleanly stops the embedded runtime.
- Hardware nodes that rely on OS-specific serial ports or GPIO pins require the corresponding local drivers and permissions.

## Help & Upstream Project

- Official Node-RED documentation and user guide: https://nodered.org/docs/
- [Nimi fork](https://github.com/nimiplatform/node-red) · [Report an issue](https://github.com/nimiplatform/nimi/issues)
