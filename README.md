# 门店价格通信与核价网关

总部录入价格变更，门店的电子价签和收银机先保存各自收到的签名价格包。发布员看到所有已登记终端的有效准备回执后，可以授权切换。收银机按商品请求核价，网关检查该收银机和该商品关联的全部价签是否都能证明相同金额。准备完成和实际显示是两条不同的回执。

## 运行

项目使用 Node.js 22.23.4、npm 10.9.9 以及 Node 内置的密码学、HTTP 和 SQLite 模块。

```sh
npm test
npm run build
npm run acceptance
npm start -- --registry ./registry.json --issuer ./issuer.key --database ./hub.sqlite --port 8080
```

业务验收在本地启动真实 HTTP 服务，使用合成门店和临时生成的设备身份办理价格切换、故障恢复、结算与离线复核。事例见 `samples/shop.js`。服务仅监听 IPv4 环回地址；外部终端使用由部署方配置的可信 HTTPS 入口。应用端和终端各用单独的账本文件，保管签名私钥，勿将私钥与注册表一同分发。

注册表为 UTF-8 JSON，版本固定为 1，顶层含 `version`、`issuerKey`、`stores`、`operators`。门店标识和设备标识由字母、数字、短横线或下划线组成，首字符为字母或数字，最长 64 字符。

| 项 | 字段 |
| --- | --- |
| 签发方 | `issuerKey` 为 Ed25519 DER SPKI 的无填充 base64url 公钥 |
| 门店 | `id`、`currency`（`CNY`）、初始 `prices` 与 `terminals` |
| 价格 | `sku`、`cents`，金额用整数分，范围从 0 到 9,999,999 |
| 终端 | `id`、`kind`（`pos` 或 `label`）、应用的 `skus`、设备 `publicKey` 和 `tokenHash` |
| 操作员 | `id`、有权处理的 `stores`、`role`、`tokenHash` |

使用随机高熵 Bearer 凭据，其 SHA-256 小写十六进制值登记为 `tokenHash`。签名公钥和 Bearer 值应在所有角色及终端之间独立。每个 SKU 须至少有一个展示终端和一个 POS，每店须各配价格计划员 `planner`、发布员 `controller` 和审计员 `auditor`。账本启动后绑定注册表内容，接受无序清单的等价重排。

终端用签发方公钥验收指令，用自己的私钥签署回执。设好 `SHELF_TERMINAL_TOKEN` 后，可以用独立的本机账本执行一次收取和回传。

```sh
node src/terminal/cli.js --registry ./registry.json --key ./terminal.key --database ./terminal.sqlite --store north --terminal bread-a --url http://127.0.0.1:8080
```

同一命令加 `--fault` 用于报告展示故障。仅查询本机显示、准备记录和待投递回执时使用 `--status`，无需联机。终端把本地状态和待投递回执一同保存，联机刷新会先投递旧回执。运行端可按现场轮询周期调用，已登记的收件序号支持重试。

## 签名通信

价格指令和途经终端的回执均为 `{body, signature}`。签名输入为对应用途前缀、一个换行及 UTF-8 紧凑 JSON。对象键按 ASCII 字段名升序，价格条目按 SKU 排序。签名为无填充 base64url 的 Ed25519 字节。摘要为同一签名输入的 SHA-256 小写十六进制值。

- 指令使用前缀 `shelf-price:instruction:v1`。通用字段 `v` 固定为 1，包含 `store`、`terminal`、`revision`、`releaseHash` 与 `kind`。`prepare` 附带 `currency`、`entries`。`switch` 附带对应准备指令的 `prepareHash`。
- 回执使用前缀 `shelf-price:evidence:v1`。字段是 `v`、`store`、`terminal`、`revision`、序号 `seq`、`prepareHash` 与 `kind`。`prepared` 表示现已持久暂存，`shown` 表示按照对应授权已切换，`fault` 表示之前的设备证据需重新获得。序号在终端身份内单调递增。
- `releaseHash` 承诺门店、币种、发布号码、直接基准版本和全店价格表，完整的内部计划按版本保留。终端仅取得指向自身的授权价格明细。

首个授权版本为 0，终端仍要确认版本 0 才可核价。一次只准备一个新版本。签发切换指令以后，历史动作保留，新的调整须作为新版本办理。取消准备不会重用版本号。旧回执只在曾确认的完全相同消息上可重试。回执报告的已显示版本最多落后一个直接已生效版本，且当前商品金额须完全相同，才能继续核价。在网关确认的证据失效或缺失时，核价返回具体缺口。网关所见为已收到的终端陈述，物理终端自行断线时尚未传达的状态尚不能由网关证实。

## HTTP 接口

下表的 `S` 为门店，`T` 为终端，`R` 为发布版本，`K` 为 SKU，`Q` 为回执序号。写入使用最多 64 KiB 的无压缩 UTF-8 `application/json`。所有接口均使用 `Authorization: Bearer …`。新写入返回 201，同一请求的可确认重试返回 200。

| 方法与路径 | 权限和内容 |
| --- | --- |
| `POST /v1/stores/S/releases` | 计划员提交 `requestId`、`base` 和 `changes` |
| `POST /v1/stores/S/releases/R/activate` | 发布员提交 `requestId` 和确切 `releaseHash` |
| `POST /v1/stores/S/releases/R/abort` | 发布员取消准备，字段同上 |
| `GET /v1/stores/S/terminals/T/packets` | 对应终端读已生效的双指令和可选的待准备包 |
| `POST /v1/stores/S/terminals/T/receipts` | 对应终端上传已签名回执 |
| `GET /v1/stores/S/terminals/T/quote/K` | 有权处理该 SKU 的 POS 核价并读取所依据的价签与 POS 证据序号 |
| `GET /v1/stores/S/terminals/T/price-proof/K` | 审计员在核价成立时取得签名价格证明 |
| `GET /v1/stores/S` 和 `GET /v1/stores/S/releases/R` | 审计员查询门店与发布详情 |
| `GET /v1/stores/S/terminals/T/receipts/Q` | 审计员查询原始签名回执 |
| `GET /v1/stores/S/releases` 和 `GET /v1/stores/S/events` | 审计员按 `after` 和 `limit` 分页查看发布与事件，续页起点为 `nextCursor` |

核价时按 SKU 的适用终端取证。同店另一张不展示该商品的价签缺证时，这个 SKU 仍可结算，前提是它自己的展示和收银证据可用。收到故障后，终端可重新准备相应包并重新报告显示恢复。错误署名、串店以及较旧代次的切换不会改变有效显示。

价格证明由网关用独立的 `shelf-price:audited-quote:v1` 用途签发，同时包含指定终端的授权价格、作用范围和实际回执。审批证据可转存，离线核验使用可信注册表。

```sh
node src/main.js --registry ./registry.json --verify-proof ./price-proof.json
```

离线核验确认保存时引用的设备证据与签名价格一致，当前结算请使用在线核价。审批和切换由 `src/distribution` 管理，价规及终端范围由 `src/catalog` 管理，终端有本地持久状态，核价与证据绑定由 `src/checkout` 管理。
