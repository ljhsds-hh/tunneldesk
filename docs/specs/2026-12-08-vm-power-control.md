# 需求规格：Azure VM 电源控制（启动 / 释放）

- 日期：2026-12-08
- 状态：已实现（本地验证通过；真实环境待验收，见 `../manual/vm-power-acceptance-checklist.md`）
- 关联文档：`2026-11-10-azure-bastion-mode.md`（Bastion 基线）、`2026-11-10-phase2-protocol-support.md`（阶段二）
- 需求来源：2026-12-08 对话，用户口述 + 4 轮澄清

---

## 0. 背景

v0.2 起 TunnelDesk 能在程序内托管 Azure Bastion 的 50022 隧道，并一键打开远程桌面。但 VM 本身的开机 / 关机仍需用户打开 Azure 门户操作，程序内做不到：VM 停机后隧道必然失败，用户只能切到浏览器去门户点「启动」，再回到 TunnelDesk 手动重连。

本次把**门户里的「启动 / 停止」**搬进「连接管理 → Azure Bastion」卡片：读取 VM 电源状态、启动 VM、关闭并释放 VM。范围限定为 **ARM 控制面电源状态**，不是在虚拟机内部执行 `shutdown`。

| 术语 | 含义 | 对应命令 |
| --- | --- | --- |
| 启动 | 门户的「启动」 | `az vm start --ids <VM 资源 ID>` |
| 关闭并释放 | 门户的「停止」（释放计算资源、停止计算计费） | `az vm deallocate --ids <VM 资源 ID>` |
| 已停止（未释放） | 门户里没有对应按钮，仍计计算费 | 本次**不提供**该操作，仅在状态中展示 |

> 门户的「停止」= deallocate。`az vm stop`（保留分配）不是用户所指，本次不做。

---

## 1. 硬约束

| 编号 | 约束 | 说明 |
| --- | --- | --- |
| C1 | **零泄漏** | VM 资源 ID / Bastion 名称 / 资源组不得出现在日志、错误文本、诊断输出、SSE 帧中；沿用 `bastion/mask.ts` 的 `maskSecrets`。仓库内不得出现真实值 |
| C2 | **单 VM** | 只操作 Bastion 配置里 `targetResourceId` 指向的那一台 VM，不提供多 VM 切换 |
| C3 | **不改 Azure 侧配置** | 只调用电源动作与实例视图读取，不改 VM / NSG / Bastion / 入站规则 |
| C4 | **破坏性操作必须确认** | 「关闭并释放」必须二次确认；仅在 VM 状态为「运行中」时可用 |
| C5 | **电源状态不落盘** | 电源状态与权限错误只保存在内存，随快照下发；不写入 `config.json`，避免配置版本迁移 |
| C6 | **不改变现有监听行为** | 关机时只断开 SSH、停止 50022 隧道与全部远程桌面；本机端口映射监听与内网代理保持现状（监听仍绑定，连接被立即拒绝） |
| C7 | **权限由使用者自证** | 程序不做自动权限探测；提供自检手顺 + 首次使用提醒 + 权限不足时的可操作提示 |

---

## 2. 功能需求

### FR-1 电源状态读取

- 命令：`az vm get-instance-view --ids <VM 资源 ID> --query "instanceView.statuses[].code" --output json`
- 解析出 `PowerState/<x>`，映射为下列相位；无 `PowerState/` 项、JSON 非法或 az 失败时为 `unknown`：

| Azure 状态 | 相位 |
| --- | --- |
| `PowerState/running` | `running` |
| `PowerState/starting` | `starting` |
| `PowerState/stopping` | `stopping` |
| `PowerState/stopped` | `stopped` |
| `PowerState/deallocated` | `deallocated` |
| 其它 / 缺失 | `unknown` |

- 状态随每秒快照下发，界面显示相位与「上次检查时间」。
- 有电源操作进行中时**不**重复读取（避免与操作竞态），直接返回当前快照。

### FR-2 启动 VM

1. 接口立即返回（不阻塞），后台执行；界面通过快照看到「启动中」。
2. 先读一次状态：已 `running` 则不调用 `az vm start`，直接进入第 4 步。
3. 调用 `az vm start --ids <VM 资源 ID>`，等待完成（超时 10 分钟）。
4. 再次读状态，必须为 `running`；否则报错「启动后 VM 状态为 X，请稍后刷新状态确认」。
5. 启动成功后恢复 50022 隧道（`bastion.ensure()`，最多重试 3 次、间隔 10 秒，因为 Windows 起来后 sshd 可能还没就绪）。
6. 隧道就绪后**沿用现有链路自动恢复 SSH**（`bastion` 的 `ready` 事件 → `handleBastionReady` → 映射监听与防火墙对账），本次不新增恢复逻辑。
7. `autoStartTunnel` 关闭时不自动恢复隧道，只记日志并提示手动启动。

### FR-3 关闭并释放 VM

1. 接口立即返回，后台执行；界面显示「停止中」。
2. **先只读一次电源状态**（无副作用）：已 `deallocated` 则直接结束，**不打断**现有 SSH、隧道与远程桌面。
3. 确认需要关机后才断开 SSH 链路、停止 50022 隧道、关闭全部远程桌面会话，再调用电源命令（避免隧道退出触发自动重连与日志刷屏）。
4. 调用 `az vm deallocate --ids <VM 资源 ID>`，等待完成（超时 10 分钟）。
5. 再次读状态，必须为 `deallocated` 或 `stopped`；否则报错。
6. **失败回滚**：电源命令失败且 VM 仍在运行时，程序恢复刚才断开的隧道与 SSH，不把使用者留在断线状态。
7. 关机后本机端口映射监听保持绑定（现有设计），连接会被立即拒绝并提示「隧道离线」。

### FR-4 权限自检手顺与首次提醒

程序**不**做自动权限探测（Azure 没有 start/stop 的 dry-run，自动探测存在误判风险）。改为：

- **自检手顺**（界面内可展开 + README）：三条命令 + 每条一句判据。

  1. `az account show --query user.name -o tsv` → 确认当前 `az login` 的账号
  2. `az role assignment list --assignee <上一步输出> --scope <VM 资源 ID> -o table` → 出现 `Contributor` / `Owner` / `Virtual Machine Contributor` 即具备；只有 `Reader` 则不具备
  3. `az vm get-instance-view --ids <VM 资源 ID> --query "instanceView.statuses[?starts_with(code,'PowerState/')].code" -o tsv` → 能输出 `PowerState/running` 说明读权限正常（零风险）

- **首次使用提醒**：首次点击「启动 VM」时弹一次说明（需要什么权限、失败会怎样、去哪自检），确认后记入 `localStorage`，之后不再弹；卡片上保留自检入口随时可看。提醒确认（ack）与「已验证」记录绑定同一个 `targetResourceId`：换一台 VM 或任一操作出现 `AuthorizationFailed` 后，提醒需要重新确认。
- **失败即结论**：权限不足时 `az vm start` / `az vm deallocate` 会立刻失败且 VM 状态不变，因此「点一次就知道」是安全的；此时界面给出可操作提示（缺哪个 action、该授什么角色、或换账号 `az login`）。
- **账号输入框**：自检说明展开后可填入第一步输出的 Azure 账号，后续命令随之带上该值。账号只保留在当前页面会话（刷新即清空），不写入配置、不下发后端；输入限制为字母、数字、`@`、`.`、`_`、`-` 且不得以 `-` 开头。
- **复制替换真实值**：命令中显示的 `<VM 资源 ID>` 为占位符，复制时替换为配置中的真实资源 ID。
- **已验证标记**：启动与释放**都真正执行过** `az` 电源命令并成功后，在浏览器本地存储记录「已验证可开关机」，此后隐藏自检说明、点击「启动 VM」不再弹首次提醒。
  - 记录绑定当前配置的 `targetResourceId`：配置改成另一台 VM 后记录自动失效（提醒确认一并失效）。
  - 结算依据是服务端下发的 `lastCompleted`，前端按 `(bootId, seq)` 游标处理：`seq` 每次操作结束递增，`bootId` 标识产生结果的服务端进程；服务端重启后 `seq` 从 1 重新计数，前端发现 `bootId` 变化即重新结算，不依赖「观察快照跳变」，因此切页面、多标签、刷新、重启程序都不会漏记或重复记。
  - 只有 `executed && ok` 才算验证；VM 已处于目标状态而跳过命令的空操作不算。
  - 任一操作出现 `AuthorizationFailed` 时清除对应标记与提醒确认，自检说明与首次提醒恢复。

### FR-5 电源守卫（保护自动启动隧道）

- 程序启动、以及修改 Bastion 目标配置后自动拉起隧道前，先读一次 VM 电源状态：
  - `stopped` / `deallocated` / `stopping` → 跳过拉起隧道并记日志，不产生必然失败的隧道重试。
  - 读状态失败（az 不可用 / 未登录 / 无读权限）→ 记警告并视为「状态未知」，**保持现有行为**继续尝试拉起隧道；**不得**把上一次读到的旧相位当作当前状态。
- 创建主机、连接、测试、打开远程桌面、启动 50022、一键停止并重连等依赖隧道的入口：VM **已知**处于停机状态时直接给出明确错误「VM 当前已关机，请先启动」，而不是让用户看到隧道超时。判定优先使用内存中已知的相位（避免每次连接都多一次 `az` 调用），仅在相位仍为未知时才实时读取一次。
  - 内存相位带 5 分钟时效：停机类相位过期后，拒绝前先实时复核一次——VM 已在别处（如门户）被启动时不因缓存误拦；复核失败则放行，不把用户永久锁在外面。
  - 停机相位的缓存**新鲜**时直接拦截，不额外消耗 `az` 调用；运行相位的缓存无论新旧都直接放行。
- 隧道意外退出触发自动重连前，先读一次电源相位：VM 已被外部停机时直接转入失败并提示「已跳过自动重连」，不对已停机的 VM 空转重试。

### FR-6 错误处理与脱敏

- **结构性前置检查**：每次调用 `az` 前先用 `where.exe`（Windows）/ `which` 探测其是否存在。该探测与系统语言、代码页无关；缺失时直接给出「未找到 Azure CLI」提示，不进入文本分类。
- `az` 存在但执行失败时，对 stdout + stderr 合并文本（先脱敏再处理）按下列顺序判定：
  1. 含稳定错误码 `AuthorizationFailed`（不随语言本地化）→ 权限提示，`authorizationFailed = true`
  2. az 不存在（前置探测消息、`not recognized` / `不是内部或外部命令` / `command not found` / `ENOENT`）→ 提示安装 Azure CLI
  3. 未登录（`az login` / `not logged in` / `未登录`）→ 提示先登录
  4. 其它 → 单行、截断到 300 字符的原始错误
- 任何分支都不得输出未脱敏文本；`lastError` 与日志共用同一份脱敏结果。脱敏**不区分大小写**：az 可能对资源 ID 中的段做大小写规范化（如 `resourcegroups`），精确替换会漏脱敏。
- 配置在电源操作进行中被重置时，脱敏仍使用**最后一次已知**的三个敏感值，避免边角泄漏；恢复隧道等内部日志出口同样过一遍脱敏。

---

## 3. 状态机

```text
            ┌──────────────── refresh() ────────────────┐
            ▼                                            │
  unknown ──► running ──deallocate()──► stopping ──► deallocated
     │          ▲                                          │
     └─start()──┴─────────── starting ◄───── start() ──────┘
```

- `operation` 与 `phase` 独立：`operation` 表示用户发起的操作进行中（`start` / `deallocate` / `null`），`phase` 表示 VM 实际（或乐观设置的）电源相位。
- 同一时刻只允许一个电源操作；重复调用直接拒绝（HTTP 409），不排队。
- 操作失败时 `operation` 清空，`phase` 保持操作前最后一次读到的值，`lastError` 记录原因。

---

## 4. 接口

| 方法 | 路径 | 行为 | 成功响应 |
| --- | --- | --- | --- |
| POST | `/api/bastion/vm/refresh` | 立即读一次电源状态 | `200 { vm }` |
| POST | `/api/bastion/vm/start` | 触发启动，立即返回 | `202 { ok: true }` |
| POST | `/api/bastion/vm/deallocate` | 触发关闭并释放，立即返回 | `202 { ok: true }` |

- 未配置 Bastion → `409`；已有电源操作进行中 → `409`。
- 三个接口都只允许本机访问，写操作校验 `Origin`（沿用现有规则）。

快照 `bastion.vm` 结构：

```ts
interface VmPowerCompleted {
  bootId: string;                    // 产生结果的服务端进程标识；重启后 seq 从 1 重新计数
  seq: number;                       // 每次操作结束递增
  action: 'start' | 'deallocate';
  executed: boolean;                 // 是否真正执行了 az 电源命令
  ok: boolean;
  authorizationFailed: boolean;
}

interface VmPowerSnapshot {
  phase: 'unknown' | 'starting' | 'running' | 'stopping' | 'stopped' | 'deallocated';
  operation: 'start' | 'deallocate' | null;
  /** 上一个操作被配置变更/退出打断后，等待其 az 调用真正结束的收尾状态。 */
  draining: boolean;
  /** 最近一次结束的电源操作结果；配置变更、重置或取消后清空。 */
  lastCompleted: VmPowerCompleted | null;
  checkedAt: string | null;
  lastError: string | null;
  authorizationFailed: boolean;
}
```

### 4.1 状态生命周期与并发

- **代际（generation）**：新操作开始、配置变更、重置、程序退出都会递增代际；任何异步读取在落地时若代际已变，结果一律丢弃，不会覆盖更新的相位。**乐观相位的写入同样受代际围栏**：关机流程在断开隧道（可能等待数秒）之后、下发电源命令之前再次校验代际，期间配置被改/被重置时不对旧 VM 下发电源命令。
- **配置变更 / 重置**：清空全部电源状态（相位、完成记录、错误、检查时间），在途操作的结果不再写回。清空针对 Bastion 名称 / 资源组 / VM 资源 ID 三个目标字段的变更；修改 RDP 用户名、自动启动开关等非目标字段不清空（相位语义仍绑定同一台 VM）。
- **收尾占位（draining）**：操作被 reset/cancel 打断时，其 `az` 调用可能仍在执行；置位 `draining` 期间不接受新的电源操作（`isBusy()` 为真、`readPhase()` 返回 `null`、发起新操作返回 409），避免新旧两条电源命令并发。az 调用结束后自动解除。
- **程序退出**：`cancel()` 停止接受在途结果并把相位置为未知；已经发出的 `az` 命令不会被撤回（ARM 侧继续执行），界面提示刷新确认。
- **本地超时**：电源命令超时（10 分钟）时相位置为 `unknown` 并提示「Azure 侧可能仍在执行」，**不得**回滚成旧相位误导使用者；仅读取状态超时（未下发电源命令）时提示「读取电源状态超时」。
- **读取失败 / 操作进行中 / 收尾中**：`readPhase()` 一律返回 `null`，调用方不得把过期或乐观相位当成当前状态。
- **路由加固**：三条电源路由除 `Host` / `Origin` 校验外，还要求连接来自回环套接字。

---

## 5. 界面

位置：「连接管理 → Azure Bastion」卡片内，50022 隧道区块下方新增「VM 电源」区块。

| 元素 | 要求 |
| --- | --- |
| 状态徽章 | 相位 → 文案：`未知` / `启动中` / `运行中` / `停止中` / `已停止（仍计费）` / `已释放`；操作进行中时追加提示 |
| 上次检查时间 | 相对时间（复用 `formatRelative`） |
| 启动 VM | 相位为 `stopped` / `deallocated` / `unknown` 且无操作进行中时可用 |
| 关闭并释放 | **仅**相位为 `running` 且无操作进行中时可用；点击后二次确认，确认文案含破坏性说明 |
| 刷新状态 | 读取一次电源状态 |
| 错误提示 | `lastError` 以告警样式展示；`authorizationFailed` 时追加可操作建议 |
| 权限自检说明 | 可展开，内含三条命令与判据，命令可一键复制 |

---

## 6. 明确不做

- 不做「重启 VM」。
- 不做「停止但不释放」（`az vm stop`）。
- 不做自动权限探测按钮（见 C7）。
- 不做多 VM 切换、不做按 VM 记忆电源状态、不做定时开关机。
- 不修改本机端口映射监听与内网代理的现有行为（C6）。
- 不落盘任何电源状态（C5）。

---

## 7. 验收口径

| 级别 | 内容 |
| --- | --- |
| 本地可测 | az 参数数组、电源状态解析、错误分类与脱敏、操作状态机（注入假 az）、串行化与忙碌拒绝、电源守卫分支 |
| 真实环境必须人工验证 | 启动后隧道与 SSH 自动恢复、关闭后隧道 / RDP / SSH 全部断开且不再重连、权限不足时的提示、`az` 返回结构与预期一致 |

真实环境验收清单见 `../manual/vm-power-acceptance-checklist.md`。
