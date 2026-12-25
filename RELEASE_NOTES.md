# Release Notes — Node-RED 5.0.12

- Packaged upstream **Node-RED 5.0.11** (OpenJS Foundation, Apache-2.0) as a Nimi native desktop app (`windows-x86_64` and `macos-aarch64`) with an embedded loopback-only Node.js runtime, pre-wired Welcome Flow, and local workspace storage inside the Nimi host profile (`node-red-data/`).
- Added the non-intrusive on-demand **AI Flow Architect** drawer (`architect` text generation slot) to generate schema-validated Node-RED flow JSON from natural-language descriptions, inspect or edit before deployment, and explain active workspace tabs.
- Adopted Nimi App Shell 0.28.0, SDK 0.27.1, and App Tools 0.18.1 with canonical `snapshot.revoked` handling, stable `snapshot.view.viewKey` isolation, and stale-stream guards that stop in-flight AI responses on sign-out or account switch while keeping local flows and drafts intact on transient disconnects.
- Release 5.0.12: configured dedicated Apple Silicon macOS build workflow and upgraded `@nimiplatform/app-tools` to `0.18.4` for dual-platform desktop packaging.
