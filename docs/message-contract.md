# 消息资料约定

## 适用范围

这份资料描述港区移动机械定位资料包的本地输入边界。设备类型为 `vehicle_tracker`。轨迹包序号由终端产生；同一包可能经多个网关转发。

## 公共字段

- 时间使用带时区的 ISO 8601 字符串。`observedAt` 是设备声明的观察时间，`receivedAt` 是资料入口收到消息的时间，两者不得互相替代。
- `eventId` 标识一条接收记录，`messageId` 标识设备原始消息；同一原始消息可以由不同链路重复转发。
- `sequence` 仅在同一设备及其当前硬件代际内有意义。设备更换、计量重置或身份轮换由场景中的业务事件说明。
- `payload` 保存对应事件的原始合成字段。资料校验只保证它是对象，不声明业务处理顺序。

## 策略资料

场景中的策略类型包括：`gateway_assignment`, `restricted_zone`, `shift_permission`。`issuedAt` 表示资料发布时刻，不能据此推断设备已经应用；设备事实以事件中可核对的回执为准。

## 事件资料

样例事件类型包括：`gateway_seen`, `track_packet`, `config_ack`, `handover_requested`, `shift_closed`。输入允许迟到和重复转发，调用方应保留原始记录以便复核。

## 运行时场景包 v2

本仓库的服务与回放器使用在上述信封之上扩展的 `cc-yard-port-pack/v2` 场景包，
额外声明网关、区域几何、车辆/班次/驾驶人/允许区域的独立有效期、配置发布版本与机器可执行期望；
字段语义、接管状态机、告警裁决与断言清单见 [`scenario-pack.md`](./scenario-pack.md)。

- `fixtures/scenario.json`：本契约的 v1 资料包，由 `src/fixture-validator.mjs` 做结构校验，不参与业务状态判断。
- `fixtures/port-alpha-dual-gateway.json`、`fixtures/port-beta-basin-night.json`：可完整回放的 v2 组合场景。
- `src/generate-scenario.mjs`：按种子生成新的 v2 输入，用于验证“换一套车辆、网关、班次与轨迹”。

v2 中 `track_packet.sequence` 明确为该轨迹包在设备+硬件代际内的递增序号；其他事件的 `sequence` 仅作设备消息序号，不进入轨迹归并序号空间。
