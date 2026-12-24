# Node-RED 可视化流程工坊

Node-RED 是一款低代码可视化事件驱动编程工具，可用于编排本地服务、API、物联网设备与自动化工作流。本桌面版在本地内置完整的 Node-RED 运行时与可视化画布编辑器，并提供按需触发的 Nimi **AI 流程架构师（Flow Architect）**。

## 核心功能

- **可视化编排事件驱动流程**：从左侧节点面板拖拽节点（Inject、HTTP Request、Function、Switch、Change、MQTT、WebSocket、File、Debug 等），在画布中连线并点击 **Deploy** 即时部署运行。
- **实时调试消息流**：点击触发节点，在右侧 Debug 调试面板中实时观察完整的消息载荷与状态输出。
- **自然语言生成流程（按需调用）**：点击右下角 **Flow Architect** 按钮打开侧栏，用自然语言描述自动化任务，预览并通过结构校验后，一键将生成的 Node-RED 流程作为新标签页部署到实时画布中。
- **解读当前活动流程**：在侧栏切换至 **Explain Active Flows**，直接读取当前 Node-RED 画布中的所有流程标签与节点链路，生成清晰易懂的功能说明。

## 快速开始

1. 打开 Node-RED 即可直接使用，无需登录墙；首次启动会在 Nimi 分配的宿主配置目录中自动初始化本地运行时，并预置一条可运行的 **Welcome Flow**（`Trigger Heartbeat` → `Format Event Summary` → `Debug Output`）。
2. 点击 **Trigger Heartbeat** 节点左侧按钮并打开右侧调试栏（虫子图标），即可立即看到实时运行结果。
3. 需要用自然语言生成新流程或解读现有流程时，点击右下角 **Flow Architect** 打开侧栏。
4. 点击 **Generate Flow** 或 **Explain Active Flows** 时，按需在模型胶囊中选择 `text.generate` 模型或在提示时连接 Nimi Runtime 即可。

## 配置与模型槽位

- **AI Flow Architect（`architect`）**：仅在你主动点击 **Generate Flow** 或 **Explain Active Flows** 时调用已配置的 Nimi `text.generate` 模型，应用启动阶段不会自动发起任何 AI 请求。
- **可编辑流程 JSON**：AI 生成的流程在部署前会自动校验节点结构、坐标与唯一连线 ID，你也可以在 JSON 预览区手工调整后再点击 **Deploy Flow to Node-RED**。

## 数据与隐私

- **应用自有本地存储**：所有流程文件（`flows.json`）、加密凭证、运行时配置与界面偏好均保存在本机由 Nimi 宿主分配的 Electron 配置目录 `node-red-data/` 中。
- **仅限本机回环**：内置 Node-RED 服务仅绑定 `127.0.0.1` 随机端口，并启用了来源与帧嵌入安全校验。
- **用户流程的网络访问**：你在流程中主动配置的 HTTP Request、MQTT 或扩展节点安装会直接访问对应目标地址。
- **零遥测**：已强制关闭并锁定 Node-RED 遥测与版本更新上报。

## 使用说明与限制

- 流程在 Node-RED 应用窗口打开期间运行；关闭窗口时会优雅停止内置运行时。
- 涉及本机串口或硬件外设的扩展节点需要操作系统具备对应驱动与权限。

## 帮助与上游项目

- Node-RED 官方文档与使用指南：https://nodered.org/docs/
- [Nimi 适配仓库](https://github.com/nimiplatform/node-red) · [反馈问题](https://github.com/nimiplatform/nimi/issues)
