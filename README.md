# 港区牵引车：终端登记 · 网关接管 · 缓存轨迹归并 · 区域配置同步

一个**零第三方依赖**的 Node.js（≥20）本地服务，用可替换的合成港区场景回放以下业务问题：

- 牵引车在不同作业区之间移动时，会被旧区、新区网关**短暂同时听到**；两个网关都可能认为自己负责同一终端，导致重复轨迹与互相冲突的禁行区配置。
- 强制“只认最后上线网关”会在地下通道/重叠区的信号切换处制造轨迹空洞。
- 轨迹包带设备内递增序号，转发存在重复、乱序、部分缓存；去重不能只看坐标和时间——同一坐标的两次接近可能是真实往返。
- 安全部门可在班次中调整禁行区；**只有终端实际 applied 的版本**决定当时是否应报警，后台计划版本不能冒充生效；迟到回执要按设备应用时间回溯裁决。
- 接管窗口内的越界告警、未确认配置、旧网关迟到回执归入**同一班次**，并决定车辆下一次能否接单；旧网关失联不能永久阻塞车辆进入新区。

项目自带 Web 调度控制台（地图回放、时间线、事项、操作）、确定性回放 CLI、机器可校验的场景期望与完整测试。所有数据均为本地合成，不连接真实设备或外部服务。

## 快速开始

```bash
npm test                 # 23 个测试（node:test，含两套场景全期望 + HTTP API）
npm run replay           # 完整回放 Alpha 旗舰场景并打印验证报告（21 条期望）
npm run replay:beta      # 回放另一套输入 Beta（25 条期望，终态为暂缓接单）
npm start                # 启动控制台 http://127.0.0.1:8123 （自动加载并播放 Alpha）
npm run generate         # 用种子生成新场景到 fixtures/generated/port-generated.json
node src/replay-cli.mjs fixtures/port-beta-basin-night.json --json   # 机器可读报告
```

无需 `npm install`（运行时只用 Node 内置模块；`node_modules` 为空也可运行）。端口可用 `PORT=8080 npm start` 覆盖。

## 三个内置输入

| 场景 | 车辆/网关 | 组合验证点 | 终态结论 |
| --- | --- | --- | --- |
| `fixtures/port-alpha-dual-gateway.json` | 2 车 / 2 网关 | 双网关重叠共见（含 seq14 迟到补全）、稳定探针→排空、旧网关断电离线兜底提交、v2 实时告警、v3 迟到 applied 回执触发补判、坐标 (760,520) 三次真实往返、乱序/重复/部分缓存、seq6 全链路丢失、调度确认全部事项 | 主车 10:10 **可接单**（21/21 期望） |
| `fixtures/port-beta-basin-night.json` | 3 车 / 3 网关 | 完全不同的夜班坐标与身份；seq6 三网关共见；旧网关离线且**无排空回执**（迟到窗口到期闭合）；v2 仅 `received` 未 applied → 穿越新泵房区不按 v2 告警；v1 告警无人确认；第三车驾驶人授权 21:45 到期 | 主车与第三车 **暂缓接单**，第二车可接单（25/25 期望） |
| `fixtures/scenario.json` | 资料包契约 v1 | 保留原始消息契约与结构校验（`npm run validate`） | 仅结构校验 |

换一套输入：复制/编写一个 `cc-yard-port-pack/v2` 包（格式见 [`docs/scenario-pack.md`](docs/scenario-pack.md)），
或用生成器：

```bash
node src/generate-scenario.mjs --seed 7 --vehicles 4 --out /tmp/my-pack.json
node src/replay-cli.mjs /tmp/my-pack.json
```

生成器对任意种子产出完整组合剧情并自带期望；测试覆盖 seed 1/42/7。

## 控制台

`npm start` 后打开 <http://127.0.0.1:8123>：

- **顶部回放栏**：选择场景 → 加载 / ▶播放（虚拟时钟，多档速度）/ 暂停 / 单步 / 重置 / ✓运行验证（无头跑全部期望并弹窗展示）。
- **指标卡**：登记车辆数、当前可接单数、未闭合阻断事项、未确认告警。
- **车队表**：每车的负责网关（含离线标记与网关色）、终端**实际生效配置**与后台计划版本、缺口序号/空洞数、未闭事项、接单结论徽章；点击行切换详情与地图。
- **地图画布**：合成坐标平面图；工作区/生效禁行区（红实线，标注生效版本）/计划未生效区（琥珀虚线，标注“计划 vX 未生效”）；网关覆盖圈与状态；归并轨迹（深色主线）；单网关点用网关色、多网关共见用白底深环+网关色卫星点（形状+颜色双编码）；缺口橙色虚线与三角标记；告警段红色高亮与标签；悬停查看序号、时间、坐标、每条副本链路（eventId/网关/缓存批次/接收时间）。
- **时间线 SVG**：配置发布/生效、告警（实时/补判/确认）、接管发起/探针/排空/离线/提交/撤回、人工确认，带阶段条与悬停详情。
- **右侧详情**：设备身份与硬件代际、驾驶人/班次/允许区域的独立有效期、配置实际版本 vs 计划版本、覆盖缺口与各网关序号、朴素单网关基线丢失点、坐标往返证据、接管单状态机时间线、告警确认按钮。
- **事项列表**：接管进行中、迟到收集、配置待应用、越界告警、回执失败等；可“确认关闭”，配置事项可“人工接受未生效风险”（waive，留审计）。
- **调度操作**：对选中车辆发起接管（选目标网关）、撤回未提交接管、人工确认接管；与回放脚本中的 `operator_action` 走**同一个服务入口**。
- 页面每 1s 轮询 `/api/state`；所有操作即时刷新。

## HTTP API

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/state` | 全量快照（车队结论、轨迹点与副本、覆盖、告警、事项、接管单、命令、审计、回放进度、场景列表） |
| `GET /api/packs` | `fixtures/` 下可用场景包 |
| `POST /api/verify` | `{path}` 无头完整回放并返回期望报告 + 快照 |
| `POST /api/replay/load` | `{path}` 加载场景为回放会话 |
| `POST /api/replay/play` / `pause` / `step` / `reset` / `run-all` | 回放控制（`play` 可带 `speedSimMs`，每 200ms 推进的虚拟毫秒） |
| `POST /api/operator/action` | 调度操作：`{action: request_takeover\|withdraw\|manual_confirm\|ack_alarm\|resolve_item\|waive_config, ...}` |
| `POST /api/ingest` | 实时记录入口（单条或 `{records:[...]}`），供未来真实网关适配器接入 |
| `POST /api/config/releases` | 安全部门实时发布禁行区版本 |
| `GET /`、`/app.js`、`/styles.css` | 静态控制台（路径穿越防护） |

示例：

```bash
curl -s -X POST localhost:8123/api/operator/action -H 'content-type: application/json' \
  -d '{"action":"request_takeover","deviceId":"dev-trk-01","toGatewayId":"GW-B","by":"调度员"}'
```

## 核心设计

### 1. 登记与有效期分离

`devices` 是不可复用的设备身份（含 `hardwareEpoch`，代际切换重置序号空间）；
`vehicles` 把设备绑定到车辆/车牌，而 `shift`、`driver`、每条 `allowedZones` 授权各有独立
`validFrom/validTo`。`evaluateVehicle` 在给定时刻分别校验，任一失效即 `hold` 并给出原因码。

### 2. 接管状态机（证据 + 窗口 + 兜底）

- 观测≠归属：`gateway_seen`/轨迹副本只更新“谁听到了”；`responsibleFor` 只由初始绑定或
  **已提交**的接管单决定。双网关重叠会生成 info 级事项与地图证据，但不会自动切归属。
- 发起接管后进入 `probe`：目标网关需在 `probeSpanMs`（默认 90s）跨度内有 ≥`probeMinReports`（2）
  条新鲜稳定证据，才进入 `drain` 并向旧网关发 `handover_drain`，设 `drainMaxMs`（默认 8 分钟）截止。
- 提交路径有四条：旧网关排空回执 `drain-complete`；旧网关离线经 `offlineGraceMs`（30s）兜底
  `old-gateway-offline`；排空超时 `drain-timeout`；调度 `manual_confirm`（记录 `probeProven` 豁免）。
  未提交可 `withdraw`，归属保持旧网关；已提交不能撤回，需发起新接管回退。
- 提交后开设 `late-collection` 阻断事项：旧网关迟到的轨迹/回执继续按序号归并到同一班次与接管单，
  排空回执到达即闭合，或 `lateWindowMs`（10 分钟）到期自动关闭——旧区失联不会永久卡住新车次。

### 3. 轨迹归并（身份按序号，不按坐标）

`TrackLog` 以 `(deviceId, hardwareEpoch, sequence)` 为规范点身份，`messageId` 核对原始消息；
每条接收入口 `eventId` 幂等，同一原始消息的多条网关转发成为同一规范点的 `copies[]` 溯源。
乱序插入后按序号排序；`coverage()` 输出缺失序号、`missing-sequence` 与 `time-gap` 两类缺口、
各网关观测序号集合、双/多网关共见序列、路径长度与身份冲突。

报告同时给出两个错误基线用于对照：

- `naiveLastGatewayCoverage`：只保留最终负责网关的副本 → Alpha 丢失 9/22 点、Beta 丢失 5/13 点；
- `coordinateOnlyDedupe`：按坐标+时间窗聚类 → 会把 Alpha `(760,520)` 的 seq 7/10/12 三次真实往返
  折叠成一个点；规范归并保留为三个独立点。

### 4. 配置生效时间线与告警裁决

`configReleases` 只是后台计划（`issuedAt`）。只有 `result=applied/active` 的 `config_ack`
进入每设备的生效时间线，生效时间取终端声明的 `appliedAt ?? observedAt`（迟到回执可回溯）。
每次轨迹/回执变化后 `reconcileAlarms` 对每个点选取**当时已生效**的最新版本，再用该版本的
禁行多边形裁决；连续序号同区合并为 episode，告警 id 稳定可被调度确认。迟到配置回执导致的
历史告警标记 `late-reconciliation`。未应用的新版本产生 `config-pending` 阻断事项，
直到 applied 回执或调度 `waive_config` 风险接受。

### 5. 班次内事项与接单结论

所有事项带 `deviceId/shiftId/handoverId`。`evaluateVehicle` 汇总：班次/驾驶人/允许区有效期、
负责网关在线与联系新鲜度、配置同步状态、全部 open 的 blocking 事项
（`boundary-alarm-unack`、`config-pending`、`handover-in-progress`、`late-collection-open`、
`config-rejected`、`receipt-failed` 等）与覆盖缺口警告，输出 `eligible/decision/reasons/warnings/checks`。
Alpha 终态全部闭合 → `dispatchable`；Beta 保留未确认告警与未应用配置 → `hold`，
第三车另有驾驶人授权过期原因。

### 6. 确定性回放与验证

`ReplayRunner` 以虚拟时钟驱动同一 `PortService`：记录按 `receivedAt` 排序注入，
每条前后跑 `tick` 处理探针满足、离线宽限、排空截止、迟到窗口等时间触发转移；
`runAll` 最后推进到 `simulation.settleAt`。场景自带 `expectations`（22 种 check），
CLI、`/api/verify` 与测试共用 `runExpectations`，失败即非零退出。

## 代码结构

```
src/
  core/
    util.mjs              # 时间/几何（点在多边形）/坐标归一化
    scenario-loader.mjs   # v2 包读取、结构校验、路径解析、包列表
    track-merger.mjs      # TrackLog 归并、覆盖缺口、朴素/坐标去重错误基线
    PortService.mjs       # 领域引擎：登记、接管 FSM、配置时间线、告警裁决、事项、接单结论、快照
    expectations.mjs      # 机器断言注册表
    replay-runner.mjs     # 确定性回放 + 文本报告
  replay-cli.mjs          # 命令行回放/验证（--json/--list）
  generate-scenario.mjs   # 种子场景生成器（可换输入）
  server.mjs              # node:http API + 静态控制台 + 回放会话
  web/                    # index.html / styles.css / app.js（零依赖控制台）
  fixture-validator.mjs  # 既有契约 v1 资料校验（保留）
  validate-fixture.mjs    # 既有校验 CLI
fixtures/
  scenario.json                       # 契约 v1 资料包（原始材料）
  port-alpha-dual-gateway.json       # 旗舰组合场景（21 期望）
  port-beta-basin-night.json         # 第二套输入（25 期望）
  generated/port-generated.json       # npm run generate 产物（gitignore）
test/                     # node:test：契约、归并、引擎流程、场景回归、HTTP API
docs/message-contract.md  # 原始消息契约
docs/scenario-pack.md     # v2 场景包格式与状态机/断言说明
```

## 扩展为真实网关接入

`POST /api/ingest` 接受与场景流相同信封的记录（`eventId/messageId/deviceId/type/observedAt/receivedAt/...`），
可在 `src/server.mjs` 前加一个网关适配器，把各网关 MQTT/HTTP 上报归一化为该信封；
服务端不依赖回放时钟时使用 `Date.now()` 作为处理时钟，时间触发转移由状态接口/定时器驱动
（当前控制台轮询会触发快照；生产可加一个 `setInterval(() => service.tick(Date.now()), 1000)`）。

## 说明

- 所有标识、坐标、时间、人员与事件均为本地合成，不含真实设备或个人信息。
- 运行时与测试零第三方依赖；仅在本项目之外的 `/tmp/uitest` 中尝试过 Playwright 做可选截图核验。
