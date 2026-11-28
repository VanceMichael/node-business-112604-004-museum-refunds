# 主题免费票替换与跨馆联票原路退费

Node.js 票务后端，办理普通购票、代购同行者、主题资格复核、同日权益替换、联网检票与原路退费。
目标不是把退款按钮做得更顺，而是让 **钱款处理与真实入场权益在同一条事务里收敛**：
观众不会在检票口才发现旧票已退、新票没接上，账上也不会多退一笔或让同一名额被卖两次。

运行环境为 Node.js 22.23.4，没有第三方运行依赖。

## 快速开始

```sh
npm ci --ignore-scripts
npm run check          # 资料格式 + 业务不变量核查
npm test               # 32 个业务/联调测试
npm start              # 票务后端，默认 127.0.0.1:4310
npm run peer           # 合成收单端，默认 127.0.0.1:4300
```

同时启动两者并让退款真实打到收单端：

```sh
PEER_URL=http://127.0.0.1:4300 npm start
```

可用环境变量：`PORT`、`HOST`、`TICKET_STATE`（默认 `.local/ticket-state.json`）、`TICKET_CATALOG`、
`PEER_URL`、`TICKET_NOW`（测试固定"现场当下"，生产不要设置）。

## 办什么、怎么查

所有接口为 JSON；办理人由请求头 `x-actor-id` 标明，角色来自 `data/catalog.json`，不从请求体自报。
写接口额外接受 `Idempotency-Key`，同一办理人同键同内容只执行一次。

| 业务 | 接口 |
| --- | --- |
| 报价（逐项实付） | `POST /quotes` |
| 下单（须逐项确认金额） | `POST /orders` |
| 取消待支付订单 | `POST /orders/:orderId/cancel` |
| 同人实名更正 | `POST /orders/:orderId/identity` |
| 支付回执 | `POST /payments` |
| 资格申请 / 独立复核 / 更正 | `POST /eligibility/applications`、`/reviews`、`/corrections` |
| 逐项免费替换 | `POST /replacements` |
| 联网检票 | `POST /admissions` |
| 观众当天真正可用凭证 | `GET /passes/:personId/:date` |
| 观众全景（凭证+订单+待办+退款） | `GET /people/:personId/snapshot?date=YYYY-MM-DD` |
| 原路退费 / 查询 / 结果回执 | `POST /refunds`、`GET /refunds/:requestId`、`POST /refunds/:requestId/result` |
| 退款对账（沿原流水） | `POST /refunds/reconcile` |
| 按订单看待办 | `GET /tasks?orderId=` |
| 运营/财务处理待办 | `POST /tasks/:taskId` |

订单视图逐项给出 `amountMinor`（原项实付）、`paidMinor`、`refundedMinor`、`status`、`origin`、`refundId`，
并汇总 `paidMinor / refundedMinor / usedMinor / validMinor / unsettledMinor`。`GET /routes` 可自助列出路径。

## 关键业务约束

- **逐项报价**：`offer.items` 就是购买人确认后的逐项实付，合计必须等于 `totalMinor`；改一项去补另一项会被
  `PRICE_NOT_CONFIRMED` 拒绝。退款永远按原项金额，不向未退项目或同行者补收。
- **代购同行者**：订单有 `buyerId / purchaserId / audienceId`。付款人不因付钱取得观众身份；
  `acquiredBy=proxy` 时订单视图会明确提示。入场、查询凭证都以实名观众 `audienceId` 为准。
- **资格不自批**：申请只产生 `pending_review`，不产生任何权益。复核必须是另一名 `eligibility` 办理人，
  材料须在活动当日有效；结论按 `revision` 递增，旧版本不能覆盖新版本。审批中状态不能用于分馆依附。
- **同日同馆唯一**：同一观众同日同馆只允许一份 `valid/used` 权益。第二笔支付会形成 `unapplied` 资金与
  财务待办，不会悄悄生成第二张可用票。
- **同日依附**：分馆（`requires: gate`）必须有同日同时段有效大门。单独买分馆会在支付时被拒绝并进入资金待办。
- **替换不占新名额**：旧票项的名额在同一事务内转给免费票项；既不多占，也不会在替换途中把旧名额卖给别人。
  售完时替换失败，但不会先释放旧名额。
- **退款在途不撤旧票**：申请退款只登记流水与关联，票项仍可检。只有外部确认 `refunded` 才作废票项；
  `failed` 则恢复可用并留下财务待办；`pending` 继续沿原 `requestId` 查询。重启后 `POST /refunds/reconcile`
  会继续收敛原流水，重发也不会产生第二笔。
- **已入场不可按未使用处理**：检票是联网事务，首次入场即锁定 `used`。此后替换、退款、资格更正都不能把该项
  当作未使用；如果外部仍确认退款，会登记"已入场却退款"的运营待办，入场事实保留，不再扣款。
- **资格更正**：有权人员可用 `orderIds`/`itemIds` 限定影响范围。未使用免费项停止使用并生成
  `eligibility_correction` 待办（按原项金额选择补款/恢复，或取消）；已入场免费项保留，生成
  `used_after_correction` 运营待办。绝不自动恢复已退款的旧付费票，也不静默二次扣款。
  `resolve` 时若原项未退过钱，走 `restore`（不再收钱）；退过钱的才走 `supplement` 明示补款。
- **迟到回调**：已取消/已替换订单收到旧支付成功回执时，只登记 `unapplied` 资金和财务待办，绝不重建付费票。
- **权限**：复核员看不到订单消费明细；观众只能查本人；代购人可办自己付款订单的退款；实名更正必须同身份组
  且显式 `confirmSamePerson`，不能用于转票。

## 目录

- `server/` — 业务服务（`orders` 定价支付、`eligibility` 资格替换更正、`admission` 检票凭证、
  `refunds` 退款收敛、`service`/`router`/`http` 传输）
- `support/peer.mjs` — 合成收单端；`support/check-business.mjs` — 业务不变量核查
- `data/` — 合成目录与记录；`docs/` — 联调协议与资料约定
- `test/` — 购票、替换、检票、退款测试，覆盖部分入场、资格更正与退款未明交错

## 合成收单端与容器

`npm run peer` 默认监听 4300，状态保存在 `.local/peer-state.json`，可用 `PEER_PORT`、`PEER_HOST`、
`PEER_STATE` 覆盖。它只保存流水、不判断业务；退款 `pending/refunded/failed` 需由运营或测试通过
`POST /refunds/:requestId/result` 或对账查询回填。协议见 [联调协议](docs/联调协议.md)。

容器运行（默认仍是收单端）：

```sh
docker build -t museum-refunds-local .
docker run --rm -p 127.0.0.1:4300:4300 \
  --mount type=volume,source=museum-refunds-state,target=/home/node/state \
  -e PEER_STATE=/home/node/state/requests.json museum-refunds-local
docker run --rm museum-refunds-local npm test
```

运行票务后端时覆盖启动命令并挂载业务状态：

```sh
docker run --rm -p 127.0.0.1:4310:4310 \
  --mount type=volume,source=museum-ticket-state,target=/home/node/state \
  -e TICKET_STATE=/home/node/state/tickets.json \
  -e PEER_URL=http://host.docker.internal:4300 \
  museum-refunds-local npm start
```

命名卷保存流水，停止和重启容器不清除；`TICKET_STATE` 的 JSON 状态仓以临时文件 + fsync + 原子改名提交，
所以退款在途、免费权益和名额占位会一起持久化。所有人物、证件、账户和业务编号均为合成值。
