# 回放场景包 v2 格式（cc-yard-port-pack/v2）

本项目在 `docs/message-contract.md` 描述的资料信封（`eventId/messageId/sequence/observedAt/receivedAt/payload`）
之上，定义可被运行时直接回放与校验的场景包格式。`fixtures/scenario.json` 仍是契约 v1 资料包，
只做结构校验；`fixtures/port-alpha-dual-gateway.json` 与 `fixtures/port-beta-basin-night.json`
是完整 v2 包，`src/generate-scenario.mjs` 可按种子生成新的 v2 包。

## 顶层字段

| 字段 | 说明 |
| --- | --- |
| `schema` | 固定 `cc-yard-port-pack/v2`（缺省时若含 `gateways/vehicles/stream` 也按 v2 识别） |
| `scenarioId` / `title` / `description` | 场景标识与说明 |
| `simulation` | 虚拟时钟与状态机参数（见下） |
| `gateways[]` | 网关：`id, name, area, position{x,y}, coverageRadius` |
| `zones[]` | 区域：`id, name, kind`（`work_area` / `restricted`）、`polygon`（`[x,y]` 环，≥3 点） |
| `devices[]` | 终端登记：`id, kind=vehicle_tracker, hardwareEpoch, registeredAt`。设备身份不可复用；硬件代际变化意味着序号空间重置 |
| `vehicles[]` | 车辆绑定：`vehicleId, plate, deviceId, initialGatewayId`，以及独立有效期的 `shift`、`driver`、`allowedZones[]` |
| `configReleases[]` | 安全配置版本：`configId, version, revision, kind=restricted_zones, issuedAt, targets[], zones[]`。`issuedAt` 只是后台发布时刻 |
| `stream[]` | 按脚本顺序书写的接收记录；回放器按 `receivedAt` 稳定排序后注入（同一 `receivedAt` 保持文件顺序） |
| `expectations[]` | 机器断言，见 `src/core/expectations.mjs` |

## 独立有效期

- `shift.startsAt/endsAt`：一次作业班次窗口。
- `driver.validFrom/validTo`：该班次内驾驶人授权；到期后即使设备与班次仍有效，车辆结论也为 `hold`。
- `allowedZones[].validFrom/validTo`：每条允许区域授权各自带有效期。

运行时 `evaluateVehicle(vehicleId, at)` 分别校验三类窗口，任何一项失效都会产生阻断原因。

## 事件类型

公共信封沿用契约文档。v2 额外约定：

- `gateway_seen`：`payload.gatewayId`（或顶层 `gatewayId`）、`rssi`、`contact=stable|weak`。
  新区接管探针要求目标网关在 `probeSpanMs` 跨度内至少 `probeMinReports` 条证据，
  且末次证据距处理时钟不超过 `probeFreshMs`。
- `gateway_status` / `gateway_offline`：`payload.status=online|offline`、`reason`。
  旧网关在接管排空阶段离线，经过 `offlineGraceMs` 宽限后自动以 `old-gateway-offline` 提交，
  不等排空回执，避免旧区失联永久阻塞进入新区。
- `track_packet`：顶层 `sequence` 是**轨迹包在该设备+硬件代际内的递增序号**；
  坐标在 `payload.position{x,y}`（也接受 `payload.x/y` 或数组）。
  同一 `messageId` 经不同网关转发是同一规范点的多个副本；不同 `eventId` 是不同接收入口记录。
  `payload.cacheBatch{batchId,partial,seqRange}` 标记部分缓存补传；
  乱序到达由序号排序归并，缺失序号与超时间隔进入覆盖缺口。
- `config_ack`：`payload.result` 为 `applied|active` 才把该版本写入终端实际生效时间线
  （生效时间取 `payload.appliedAt ?? observedAt`，支持迟到回执按设备时间回溯裁决）；
  `received|observed` 只表示终端收到，不构成生效；`rejected|failed` 产生阻断事项。
- `command_receipt` / `handover_drain_complete`：`payload.commandId/handoverId/result/drainComplete/cacheStats`。
  排空回执到达会闭合 `late-collection` 事项；提交后迟到的回执仍归入同一接管单与班次。
- `handover_requested`：终端侧交接请求，生成信息事项，不直接改变归属。
- `operator_action`：与控制台按钮同一入口，`payload.action` 取值：
  `request_takeover`、`withdraw`、`manual_confirm`、`ack_alarm`、`resolve_item`、`waive_config`。
- `shift_closed`：记录班次关闭上报时间。

## 状态机

```
request_takeover
   │  （当前负责 = initialGatewayId 或最近 committed 接管的目标网关；观测到双网关不改变归属）
   ▼
active/probe ── 目标网关稳定证据满足 ──▶ active/drain（向旧网关发 handover_drain，设 deadline）
   │                                      │
   │                                      ├─ 旧网关 drain 回执 complete ──▶ committed(drain-complete)
   │                                      ├─ 旧网关离线 + offlineGrace 到 ─▶ committed(old-gateway-offline)
   │                                      ├─ drainMaxMs 截止 ────────────▶ committed(drain-timeout)
   │                                      └─ 调度 manual_confirm ────────▶ committed(operator-manual，记录 probeProven)
   └─ 调度 withdraw（仅未提交）────────────▶ withdrawn（负责网关保持旧网关）

committed 后：创建 late-collection 阻断事项；迟到轨迹/回执继续归并到同一 shift/handover；
排空回执到达或 lateWindowMs 到期自动闭合。
```

## 告警裁决

每次轨迹入库与配置回执后，`PortService.reconcileAlarms()` 按规范轨迹点重算：

1. 对每个轨迹点的 `observedAt`，选取 `appliedAt <= observedAt` 的最新已生效配置版本；
2. 用该版本 `zones` 的多边形做点包含判定；
3. 连续序号（`sequence + 1`）落在同一禁行区合并为一个 episode/告警，记录序号区间；
4. 告警 id 确定性为 `ALM:<device>:<version>:<zone>:s<startSeq>`；
5. 若告警在迟到配置回执处理时才补建，标记 `detection=late-reconciliation`；
   实时轨迹入库时建的为 `live`。调度确认告警后闭合对应阻断事项。

因此“后台已发布 v3 但终端只有 received”期间穿越 v3 新增区不会产生 v3 告警；
迟到的 applied 回执会按设备实际应用时间回溯补判。

## expectations 支持的 check

`run_errors`、`eligible`、`decision`、`reason_codes_include`、`responsible_gateway`、
`gateway_status`、`handover_status`、`effective_config`、`planned_config`、`point_count`、
`sequence_present`、`missing_sequences`、`dual_sequences`、`multi_gateway_sequences`、
`coordinate_revisit`、`alarm_count`、`alarm`、`item_status`、`open_item_codes`、
`no_open_blocking_items`、`naive_lost_points`、`late_evidence_merged`。

CLI 与 `POST /api/verify` 共用 `runExpectations`；任何摄入错误也会使整包验证失败。
