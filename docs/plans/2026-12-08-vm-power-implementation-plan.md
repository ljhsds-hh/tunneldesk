# 实施计划：Azure VM 电源控制（启动 / 释放）

> **For agentic workers:** 本计划按任务逐个实施，每个任务自带测试闭环与提交。步骤使用 `- [ ]` 语法跟踪。

**Goal:** 在「连接管理 → Azure Bastion」卡片内提供 VM 电源状态读取、启动、关闭并释放三个能力，并让自动启动隧道在 VM 停机时不再必然失败。

**Architecture:** 新增 `server/src/bastion/vm.ts`，内含纯函数（az 参数数组、电源状态解析、错误分类与脱敏）与 `VmPowerController` 状态机（注入 `runAz` 以便单测）。`App` 负责编排：关机前断 SSH / 停隧道 / 关 RDP，开机后恢复隧道；恢复 SSH 复用现有 `bastion` 的 `ready` 事件。电源状态只驻内存，经每秒快照下发，不落盘。

**Tech Stack:** Node 22 + TypeScript（后端，`ssh2` 之外无新依赖）、React 18 + Vite（前端，沿用自研 `ui.tsx` 组件）、Vitest。

**Spec:** `../specs/2026-12-08-vm-power-control.md`

## Global Constraints

- C1 零泄漏：任何 az 输出进入日志 / `lastError` / 诊断前必须经 `maskSecrets()`；仓库内不得出现真实 Bastion 名 / 资源组 / VM 资源 ID。
- C2 单 VM：只操作 `profile.targetResourceId`。
- C3 不改 Azure 侧配置：只允许 `az vm get-instance-view`、`az vm start`、`az vm deallocate` 三条命令。
- C4 「关闭并释放」必须二次确认，且仅在 `phase === 'running'` 时可用。
- C5 电源状态不写入 `config.json`，不改 `AppConfig` 结构。
- C6 关机不改变本机端口映射监听与内网代理行为。
- C7 不做自动权限探测。
- az 一律以**参数数组**下发（`runCommand('az', args, { shell: process.platform === 'win32' })`），不拼 shell 字符串。
- 文档与注释使用中文；错误文案面向使用者、可操作。

## Review Focus

规格未逐条覆盖、但最可能伤到使用者的输入与条件：

1. **az 输出被本地化 / 含 ANSI / 多行** → 解析与错误分类只能依赖稳定 token（`PowerState/`、`AuthorizationFailed`），不得依赖本地化文案。
2. **权限不足时 az 立刻失败** → `operation` 必须清空、`phase` 不得被改坏、界面给出可操作提示。
3. **VM 已运行但 sshd 未就绪** → 开机后恢复隧道需重试，不能一次失败就放弃。
4. **关机时隧道 / RDP 仍在跑** → 必须先停再断电，且不得触发 50022 自动重连与 SSH 重连风暴。
5. **操作进行中再次点击** → 必须拒绝（409），不得并发跑两个 az。
6. **读电源状态本身失败**（az 缺失 / 未登录 / 无读权限）→ 不得阻断现有的自动启动隧道行为。

---

### Task 1: `bastion/vm.ts` 纯函数

**Files:**
- Create: `server/src/bastion/vm.ts`
- Test: `server/test/vm-power.test.ts`

**Interfaces:**
- Consumes: `BastionProfile`（`../types.js`）、`maskSecrets`（`./mask.js`）、`toSingleLine` / `clampText`（`../util/text.js`）
- Produces（后续任务依赖，签名固定）：

```ts
export type VmPowerPhase = 'unknown' | 'starting' | 'running' | 'stopping' | 'stopped' | 'deallocated';
export type VmPowerOperation = 'start' | 'deallocate';

export function buildInstanceViewArgs(targetResourceId: string): string[];
export function buildPowerArgs(action: VmPowerOperation, targetResourceId: string): string[];
export function parsePowerState(stdout: string): VmPowerPhase;
export function isVmStopped(phase: VmPowerPhase): boolean;
export interface PowerErrorInfo { message: string; authorizationFailed: boolean }
export function describePowerError(text: string, profile: BastionProfile | null): PowerErrorInfo;
```

- [ ] **Step 1: 写失败测试**（`server/test/vm-power.test.ts`）

断言要点：
- `buildInstanceViewArgs(ID)` 精确等于 `['vm','get-instance-view','--ids',ID,'--query','instanceView.statuses[].code','--output','json']`
- `buildPowerArgs('start', ID)` 等于 `['vm','start','--ids',ID]`；`'deallocate'` 等于 `['vm','deallocate','--ids',ID]`
- `parsePowerState('["ProvisioningState/succeeded","PowerState/running"]')` → `'running'`；`PowerState/starting|stopping|stopped|deallocated` 各自映射；无 `PowerState/` 项、非法 JSON、空串、`PowerState/weird` → `'unknown'`
- `isVmStopped`：`stopped` / `deallocated` / `stopping` 为 true；`running` / `starting` / `unknown` 为 false
- `describePowerError`：含 `(AuthorizationFailed)` → `authorizationFailed: true` 且文案含 `Microsoft.Compute/virtualMachines`；含 `not recognized` / `不是内部或外部命令` → 提示安装 Azure CLI；含 `az login` → 提示登录；其它 → 单行且不超过 300 字符
- `describePowerError` 传入 profile 时，文本中的 `targetResourceId` / `name` / `resourceGroup` 被替换为 `***`（Review Focus 1）

- [ ] **Step 2: 运行测试确认失败**

Run: `npm --workspace server run test -- vm-power`
Expected: FAIL（`Cannot find module '../src/bastion/vm.js'` 或函数未定义）

- [ ] **Step 3: 实现纯函数**

- `parsePowerState`：先 `JSON.parse` 取数组找 `PowerState/` 前缀项（大小写不敏感）；解析失败时退回正则 `/PowerState\/([a-z]+)/i` 扫原文；仍无则 `'unknown'`。
- `describePowerError`：先 `maskSecrets` 再 `toSingleLine`；按规格 FR-6 的判定顺序分类；兜底 `clampText(text, 300)`，空文本返回 `'VM 电源操作失败'`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npm --workspace server run test -- vm-power`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add server/src/bastion/vm.ts server/test/vm-power.test.ts
git commit -m "feat(bastion): 新增 VM 电源参数构造、状态解析与错误分类"
```

---

### Task 2: `VmPowerController` 状态机

**Files:**
- Modify: `server/src/bastion/vm.ts`
- Modify: `server/src/types.ts`（新增 `VmPowerPhase` / `VmPowerOperation` / `VmPowerSnapshot`）
- Test: `server/test/vm-power.test.ts`

**Interfaces:**
- Consumes: Task 1 的纯函数；`runCommand` / `CommandResult`（`../util/process.js`）；`Logger`
- Produces:

```ts
export interface VmPowerControllerOptions {
  logger: Logger;
  profile: () => BastionProfile | null;
  /** 关机前：断开 SSH、停止 50022 与全部 RDP 隧道。 */
  beforeStop: () => Promise<void>;
  /** VM 已运行时：恢复 50022 隧道。 */
  afterRunning: () => Promise<void>;
  /** 注入以便单测；默认用 runCommand 执行 az。 */
  runAz?: (args: string[], timeoutMs: number) => Promise<CommandResult>;
}

export class VmPowerController extends EventEmitter {
  snapshot(): VmPowerSnapshot;      // { phase, operation, checkedAt, lastError, authorizationFailed }
  isBusy(): boolean;
  refresh(): Promise<VmPowerSnapshot>;
  start(): Promise<void>;           // 触发后立即返回，后台执行
  deallocate(): Promise<void>;      // 同上
}
```

`server/src/types.ts` 中 `VmPowerSnapshot` 字段与规格第 4 章一致；本任务**不**改 `BastionSnapshot`（Task 3 处理）。

- [ ] **Step 1: 写失败测试**（追加到 `server/test/vm-power.test.ts`，用假 `runAz`）

断言要点：
- 未配置 profile 时 `start()` / `deallocate()` / `refresh()` 抛错
- 启动：状态由 `deallocated` → 调 `az vm start` → 读到 `running` → `afterRunning` 被调用一次；`operation` 结束为 `null`，`phase === 'running'`
- 启动前已 `running`：不调用 `az vm start`，仍调用 `afterRunning`
- 启动后状态仍非 `running`：`lastError` 含「启动后 VM 状态为」，`afterRunning` 未调用，`operation` 清空
- 启动权限不足（假 az 返回 code 1 + `(AuthorizationFailed)`）：`authorizationFailed === true`，`phase` 保持操作前的值，`operation` 清空（Review Focus 2）
- 释放：`beforeStop` 在 `az vm deallocate` **之前**被调用（用调用顺序数组断言，Review Focus 4）；成功后 `phase === 'deallocated'`
- 释放前已 `deallocated`：不调用 `az vm deallocate`
- 忙碌时再次 `start()` / `deallocate()` 抛错，且假 az 调用次数不变（Review Focus 5）；忙碌时 `refresh()` 不调用 az
- `refresh()` 失败：记录 `lastError`，`phase` 保持原值
- 启动成功后 `afterRunning` 抛错：电源状态仍为 `running`，`operation` 清空（隧道错误由 Bastion 快照呈现）

- [ ] **Step 2: 运行测试确认失败**

Run: `npm --workspace server run test -- vm-power`
Expected: FAIL（`VmPowerController` 未导出）

- [ ] **Step 3: 实现控制器**

- 内部状态：`phase` / `operation` / `checkedAt` / `lastError` / `authorizationFailed`；每次变化 `emit('change')`。
- `start()` / `deallocate()`：前置校验（profile 存在、`operation === null`）→ 置 `operation`、清空错误、`emit('change')` → **不 await** 后台任务（`void this.run…()`），后台任务在 `finally` 清空 `operation` 并 `emit('change')`。
- 读状态用 `buildInstanceViewArgs` + `READ_TIMEOUT_MS = 30000`；电源动作用 `POWER_TIMEOUT_MS = 600000`。
- 失败统一走 `describePowerError(text, profile)` 写入 `lastError` / `authorizationFailed`，并 `logger.error('vm', message)`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npm --workspace server run test -- vm-power`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add server/src/bastion/vm.ts server/src/types.ts server/test/vm-power.test.ts
git commit -m "feat(bastion): 新增 VM 电源控制器与状态机"
```

---

### Task 3: App 编排、电源守卫与接口

**Files:**
- Modify: `server/src/types.ts`（`BastionSnapshot` 增加 `vm: VmPowerSnapshot`）
- Modify: `server/src/app.ts`
- Modify: `server/src/api/server.ts`
- Test: `server/test/vm-power.test.ts`（守卫判定相关断言）

**Interfaces:**
- Consumes: Task 2 的 `VmPowerController` / `isVmStopped`
- Produces:

```ts
// app.ts
readonly vmPower: VmPowerController;
async refreshVmPower(): Promise<VmPowerSnapshot>;   // 未配置 → AppError 409
async startVm(): Promise<void>;                     // 未配置 / 忙碌 → AppError 409
async deallocateVm(): Promise<void>;                // 同上
private async readVmPowerSafe(): Promise<VmPowerPhase | null>;  // 读失败返回 null 并记警告
private async autoStartBastionTunnel(): Promise<void>;          // init 与 saveBastion 共用
```

- [ ] **Step 1: 写失败测试**

断言要点（`server/test/vm-power.test.ts`，直接测导出的 `isVmStopped` 与 `describePowerError` 组合的守卫判定；App 装配本身由 typecheck + 现有测试覆盖）：
- `isVmStopped` 对守卫分支的判定与规格 FR-5 一致（`stopped` / `deallocated` / `stopping` 跳过；其余不跳过）

- [ ] **Step 2: 运行测试确认失败 / 保持通过**

Run: `npm --workspace server run test -- vm-power`
Expected: 守卫断言已由 Task 1 覆盖则 PASS；若新增断言则先 FAIL

- [ ] **Step 3: 实现编排**

- `App` 构造函数创建 `vmPower`，`beforeStop` = `link.disconnect()` + `await bastion.stopAll()`；`afterRunning` = 恢复隧道（`autoStartTunnel` 为真时 `bastion.ensure()`，最多 3 次、间隔 10 秒；为假时只记日志）；监听 `change` → `emit('change')`。
- `snapshot()` 组装 `bastion: { ...this.bastion.snapshot(), vm: this.vmPower.snapshot() }`。
- `init()` 与 `saveBastion()`（targetChanged 分支）改为调用 `autoStartBastionTunnel()`：先 `readVmPowerSafe()`，`isVmStopped` 为真则记日志并跳过；读失败（`null`）则保持现有行为继续 `ensure()`（Review Focus 6）。
- `prepareBastion()` 与 `openRdp()`：VM 已知停机时抛 `AppError('VM 当前已关机，请先在「连接管理 → Azure Bastion → VM 电源」启动', 409)`。
- `api/server.ts` 新增三条路由：`POST /api/bastion/vm/refresh` → `200 { vm }`；`POST /api/bastion/vm/start`、`POST /api/bastion/vm/deallocate` → `202 { ok: true }`。

- [ ] **Step 4: 运行验证**

Run: `npm --workspace server run test && npm run typecheck`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add server/src/app.ts server/src/api/server.ts server/src/types.ts server/test/vm-power.test.ts
git commit -m "feat(server): 接入 VM 电源编排、隧道守卫与接口"
```

---

### Task 4: 前端「VM 电源」区块

**Files:**
- Modify: `web/src/types.ts`（`VmPowerPhase` / `VmPowerSnapshot`，`BastionSnapshot.vm`）
- Modify: `web/src/api.ts`（`refreshVmPower` / `startVm` / `deallocateVm`）
- Modify: `web/src/pages/BastionCard.tsx`
- Modify: `web/src/styles.css`（仅在复用现有类不足时新增）

**Interfaces:**
- Consumes: Task 3 的三个接口与快照字段
- Produces: `api.refreshVmPower(): Promise<{ vm: VmPowerSnapshot }>`、`api.startVm()`、`api.deallocateVm()`

- [ ] **Step 1: 同步类型与 api 方法**

- [ ] **Step 2: 实现区块**

- 位置：`BastionCard` 内 50022 隧道区块之后。
- 相位文案：`未知` / `启动中` / `运行中` / `停止中` / `已停止（仍计费）` / `已释放`；徽章色调：运行 `ok`、启动/停止中 `warn`、其余 `neutral`。
- 「启动 VM」：相位为 `stopped` / `deallocated` / `unknown` 且无操作进行中时可用。
- 「关闭并释放」：仅 `running` 且无操作进行中时可用，点击弹 `ConfirmDialog`（描述含破坏性说明 + VM 资源 ID 打码展示），确认后调用 `deallocateVm`。
- 首次点击「启动 VM」且 `localStorage['tunneldesk-vm-power-ack']` 不存在时，先弹一次说明（需要什么权限、失败会怎样、去哪自检），确认后写入该键并继续执行。
- `lastError` 以 `callout--warn` 展示；`authorizationFailed` 时追加可操作建议。
- 可展开的「权限自检说明」：三条命令 + 每条判据，命令用 `CopyButton` 一键复制。
- 操作进行中时三个按钮全部禁用。

- [ ] **Step 3: 运行验证**

Run: `npm run typecheck && npm run build`
Expected: 前后端类型检查与构建通过

- [ ] **Step 4: 提交**

```bash
git add web/src/types.ts web/src/api.ts web/src/pages/BastionCard.tsx web/src/styles.css
git commit -m "feat(web): 连接管理新增 VM 电源区块与权限自检说明"
```

---

### Task 5: 文档、验收清单与整体验证

**Files:**
- Create: `docs/manual/vm-power-acceptance-checklist.md`
- Modify: `README.md`（第 4 / 5 / 6 / 9 / 10 节）
- Modify: `docs/specs/2026-12-08-vm-power-control.md`（状态改为「已实现（本地验证）」）

- [ ] **Step 1: 写验收清单**

真实环境逐项：V-1 状态读取、V-2 启动后隧道与 SSH 自动恢复、V-3 启动后映射与代理可用、V-4 关闭后隧道/RDP/SSH 全部断开且无重连刷屏、V-5 关闭后本机端口仍绑定且连接被拒、V-6 权限不足时的提示、V-7 `autoStartTunnel` 在 VM 停机时不空转、V-8 忙碌时重复点击被拒。

- [ ] **Step 2: 更新 README**

- 第 4 节：Bastion 场景补充电源控制与权限自检手顺
- 第 5 节：界面表「连接管理」行补充 VM 电源
- 第 6 节：安全模型补充「电源操作为控制面动作，不改 VM 配置；状态不落盘」
- 第 9 节：新增本轮本地验证记录，**未在真实环境验证的项目不得写入「真实环境验证」表**
- 第 10 节：删除「不做 `az vm start` 开机」，改为「电源控制只支持启动与释放，不支持重启与多 VM」

- [ ] **Step 3: 全量验证**

Run: `npm test && npm run typecheck && npm run build`
Expected: 全部通过；记录测试文件数与用例数

- [ ] **Step 4: 代码审查**

用 `code-review` 技能对本次改动做 Standards + Spec 两轴审查，修复确认的问题后重新跑 Step 3。

- [ ] **Step 5: 提交**

```bash
git add docs README.md
git commit -m "docs: 记录 VM 电源控制的验收清单与使用说明"
```

---

## 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| az 返回结构与预期不符（`instanceView.statuses[].code`） | 解析失败一律落到 `unknown` 并在 `lastError` 给出原文；真实环境 V-1 验证 |
| `az vm start` 返回时 Windows 尚未起 sshd | 恢复隧道重试 3 次、间隔 10 秒；仍失败由 Bastion 快照呈现错误 |
| 关机与隧道退出竞态 | `beforeStop` 先停隧道与 RDP，再调电源命令 |
| 读状态失败导致自动隧道行为回归 | 读失败保持现有行为（继续 `ensure()`），只在明确停机时跳过 |
| 权限不足被误判为其它错误 | 只认稳定错误码 `AuthorizationFailed`，其余走兜底原文 |
| 敏感值泄漏到日志 / 快照 | 所有 az 文本先 `maskSecrets` 再分类与落日志；单测锁定 |

---

## 实施结果（2026-12-08）

五个任务全部完成；两轮代码审查（三轴子代理 + 双轴独立复审）发现的问题全部修复。单测 13 文件 / 212 项通过（`vm-power.test.ts` 77 项），前端 1 文件 / 18 项通过，`npm run typecheck` 与 `npm run build` 通过。真实环境验收未执行，见 `../manual/vm-power-acceptance-checklist.md`。

### 与计划的偏差

| 偏差 | 原因 |
| --- | --- |
| `isVmStopped` 更名为 `isVmStoppedOrStopping` | 该函数对 `stopping` 也返回 true，原名不揭示这层语义（代码审查发现） |
| 新增 `readPhase(): Promise<VmPowerPhase \| null>`，`refresh()` 基于它实现 | 读状态失败时必须让调用方拿到 `null`，否则会把过期相位当成当前状态，导致隧道被永久跳过（代码审查发现的真实缺陷） |
| 「az 是否存在」改用 `where.exe` / `which` 探测（`createAzRunner`），并把 `locateAzureCli` 提到 `bastion/command.ts` 供 `BastionManager` 与电源控制共用 | 中文 Windows 下 `cmd.exe` 的本地化提示是 GBK 编码，按 UTF-8 解码后无法匹配文本模式（端到端验证发现的真实缺陷） |
| 依赖隧道的入口改用「内存已知相位优先、相位未知时才实时读取」 | 避免每次连接 / 测试 / 远程桌面都多一次 `az` 调用；规格 FR-5 原文即为「已知处于停机状态」 |
| `init()` 不再在「自动启动已关闭」分支额外读取一次电源状态 | 规格未要求；卡片本身提供「刷新状态」 |
| 「关闭并释放」确认时不再写入首次提醒标记 | 规格 FR-4 的首次提醒绑定「首次点击启动 VM」；释放确认不应静默标记为已读 |
| `ConfirmDialog` 新增 `confirmVariant` 属性 | 首次使用提醒不是破坏性操作，不应使用危险样式按钮 |
| 规格 FR-5 / FR-6 相应更新 | 上述偏差同步回规格，保持规格为唯一口径 |
| 后续补充（2026-12-08）：账号输入框、复制替换真实资源 ID、已验证标记 | 使用者要求：填一次账号即可直接复制可执行命令；成功开关机后不再反复提示自检。快照新增 `lastExecuted`，只有真正执行过 `az` 电源命令才算验证，避免把跳过命令的空操作误记为已验证 |
| 代码审查后修正（2026-12-08）：`lastExecuted` 改为带序号的 `lastCompleted` | 前端原靠「观察快照跳变」结算，切页面 / 多标签 / 刷新会漏记或重复记；改为服务端下发序号，前端按序号处理 |
| 代码审查后修正（2026-12-08）：已验证记录绑定 `targetResourceId` | 配置改成另一台 VM 后旧记录必须失效，否则会在无提示下对新 VM 执行电源操作 |
| 代码审查后修正（2026-12-08）：关机改为「先读状态 → 再断连接 → 电源命令」，失败时恢复隧道 | 原实现先摧毁连接再校验权限，权限不足时用户被留在断线状态 |
| 代码审查后修正（2026-12-08）：引入代际（generation）、`reset()`、`cancel()` | 修复并发读取覆盖新相位、配置变更后状态残留、退出后在途结果继续写回三类问题 |
| 代码审查后修正（2026-12-08）：超时不再回滚相位 | 本地超时不代表 ARM 侧停止执行，回滚成旧相位会给出错误结论 |
| 双轴复审后修正（2026-12-08）：乐观相位写入加代际围栏，reset/cancel 引入 `draining` 收尾占位 | 关机在断隧道期间配置被改时，旧操作会把「停止中」写回已清空状态，甚至对旧 VM 下发电源命令；reset 后新操作可能与旧在途 az 并发 |
| 双轴复审后修正（2026-12-08）：首次提醒确认（ack）并入已验证记录，绑定 `targetResourceId` | 原全局 ack 只写不清，授权失败 / 换 VM 后提醒不会恢复，与验收清单 V-9 矛盾 |
| 双轴复审后修正（2026-12-08）：`lastCompleted` 增加 `bootId`，前端按 `(bootId, seq)` 结算 | 服务端重启后 `seq` 从 1 重新计数，原游标会静默丢弃重启后的前几次成功操作 |
| 双轴复审后修正（2026-12-08）：电源守卫缓存加 5 分钟时效，停机拦截前先复核一次 | 无时效的缓存会让在门户手动开机的 VM 被持续 409，必须手动刷新才能解锁 |
| 双轴复审后修正（2026-12-08）：隧道自动重连前先读电源相位，停机直接转失败 | 外部停机后自动重连会对已停机 VM 空转约 2–4 分钟并刷屏日志 |
| 双轴复审后修正（2026-12-08）：脱敏改为大小写不敏感（`redactSecrets`），诊断包补 scrub `rdpSessions[].lastError`，恢复隧道日志再过一层脱敏 | az 可能对资源 ID 段做大小写规范化，精确替换会漏脱敏；其余为纵深防御补网 |
| 双轴复审后修正（2026-12-08）：读取超时与电源命令超时分开提示；`AZ_NOT_FOUND_MESSAGE` 显式分类；`CopyButton` 复制态不回显完整命令；恢复隧道 `setTimeout` unref；server tsconfig 启用 `noUnusedLocals/noUnusedParameters` | 前读超时未下发命令却提示「电源命令超时」语义不准；探测消息原靠兜底分支；复制后悬停提示绕过界面打码；其余为规范性收口 |
| 代码审查后修正（2026-12-08）：电源路由要求回环套接字；诊断包脱敏补 `bastion.vm.lastError`；创建主机 / 启动 50022 / 一键停止并重连补电源守卫 | 安全与一致性补强；`Host` 头可伪造，破坏性路由需要连接级校验 |
| 代码审查后修正（2026-12-08）：前端新增 Vitest 与 `web/test/vm-power.test.ts` | 验证标记与命令构造是纯逻辑，必须有测试保护；根 `npm test` 现在同时跑前后端 |

