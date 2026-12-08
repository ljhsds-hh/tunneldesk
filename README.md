# TunnelDesk

TunnelDesk 是一个面向个人工作流的 SSH 访问控制台，用来把「电脑 B」（Azure 虚拟机 / 跳板机）上的能力安全地借给「电脑 A」（本机）：

- **端口映射**：把 B 上的服务端口映射到 A 的 `127.0.0.1:<本地端口>`，本机应用像访问本地服务一样使用它。
- **内网代理**：在本机开一个 HTTP 代理，请求经 B 的 DNS 与网络出口发出，从而访问只有 B 能访问的内网 HTTP 服务（含 HTTPS CONNECT）。
- **代理分流**：提供 PAC 脚本，可按固定 IPv4 白名单只让指定内网地址走 B，其余网站保持 A 直连。
- **Azure Bastion 接入（v0.2）**：程序内托管 50022 隧道，并可一键打开已预填凭据的远程桌面，不需要在外部手动运行 `.bat`。

两个业务在界面上完全分开，共用同一条 SSH 连接。**B 端不需要安装任何程序、不注册服务、不新增监听端口。**

```
┌────────────── 电脑 A ──────────────┐        ┌────────── 电脑 B ──────────┐
│  浏览器 / 桌面客户端                │        │                            │
│    │ 127.0.0.1:13389               │        │  127.0.0.1:3389 (RDP)      │
│    ▼                               │        │  intranet.local:8080       │
│  TunnelDesk (Node) ── SSH ─────────┼───────▶│  OpenSSH Server (系统自带) │
│    · 端口映射监听                   │ 22 或  │    · direct-tcpip 转发     │
│    · HTTP/CONNECT 代理              │ Bastion│    · PowerShell exec       │
│    · 控制台 127.0.0.1:19000        │ 隧道端口│                            │
└────────────────────────────────────┘        └────────────────────────────┘
```

---

## 1. 环境要求

| 位置 | 要求 |
| --- | --- |
| 电脑 A | Windows 11，Node.js **22+**（开发使用 24），无需管理员权限 |
| 电脑 B | Windows 11，**OpenSSH Server** 已启用并可登录，账号具备管理员权限 |
| 网络 | A 能通过 TCP 访问 B 的 SSH 端口（Bastion 场景见第 4 节） |

A 上 SSH 直连只需 Node.js；使用 Azure Bastion 方式时另需安装 Azure CLI（≥ 2.32）并执行 `az login`。不需要 Python、.NET、Go、Rust。

---

## 2. 快速开始

```bat
:: 首次安装依赖
npm install

:: 日常启动（弹出模式选择，直接回车默认 1）
start.cmd

:: 也可以带参数启动，跳过选择
start.cmd clean
start.cmd run
```

启动窗口会让你选择模式（直接回车默认 `1`）：

| 模式 | 行为 | 适用 |
| --- | --- | --- |
| `[1] clean` | 清理 `server/dist` 与 `web/dist` → 全量编译 → 启动 | 代码有改动时 |
| `[2] run` | 跳过编译，直接用现有构建启动 | 代码未改动时 |

模式 `2` 会检查 `server/dist/index.js` 与 `web/dist/index.html` 是否存在，并打印构建产物的修改时间；缺失时明确报错并提示改用模式 `1`。**注意**：改过源码却用了旧构建时，模式 `2` 能正常启动但页面是旧的，所以只要动过代码就用模式 `1`。

> 启动脚本内的提示文字使用英文：`cmd.exe` 在 UTF-8 代码页下解析中文全角标点时，会把一行后半段误当成命令执行，纯 ASCII 最稳妥。中文说明以本文为准。

启动窗口会显示对应模式的日志；控制台运行期间窗口保持打开，关闭窗口即停止服务。如果 19000 已被占用，脚本会显示占用进程并询问；输入 `Y` 才会结束并继续，其他输入会取消并保留窗口。控制台固定监听 `http://127.0.0.1:19000`，不会对局域网开放。也可以手动启动：

```bat
npm start -- --port 19000 --open
```

首次使用：

1. 打开「连接管理」，填写 B 的地址、SSH 端口、用户名和**一次性密码**。
2. 程序会自动生成 RSA-3072 密钥，以无 BOM 方式写入 B 的用户公钥文件；管理员账号还会写入 `administrators_authorized_keys`。写入后立即用密钥复测，成功才保存主机。密码不落盘。
3. 在「端口映射」中新建映射（例如本地 `13389` → B `3389`），保存后立即监听。映射较多时可以填「分组」并按分组折叠，详见 [5.1](#51-端口映射分组)。
4. 需要访问内网网站时，在「内网代理」中启用代理，把浏览器/命令行指向 `http://127.0.0.1:8888`。
5. 只想让部分固定 IP 走代理时，在「代理分流」选择「仅白名单」，填入 IP 并保存，然后把 Windows 的「使用设置脚本」指向 `http://127.0.0.1:19000/proxy.pac`。

---

## 3. B 端准备（尽量少）

正常情况下 B 只需要满足一件事：**OpenSSH Server 正在运行，且可用密码登录一次**。

如果尚未启用（在 B 的管理员 PowerShell 中执行一次即可）：

```powershell
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
Set-Service sshd -StartupType Automatic
Start-Service sshd
Get-Service sshd
```

> 若 B 已能通过 Bastion / RDP 正常使用 SSH，则跳过本节。程序不会修改 VM、NSG、Bastion 或 B 的任何系统服务。

### 3.1 防火墙规则的管理员权限

每条映射会在 B 上创建一组同名入站/出站 TCP 规则（`TunnelDesk-<映射ID>`），删除映射时同步删除。远程 SSH 会话默认会被 Windows UAC 过滤掉管理员令牌，导致 `New-NetFirewallRule` 报 `Access is denied`。二选一：

- **推荐**：在 B 上用管理员 PowerShell 执行一次（之后远程会话即带管理员令牌）：

  ```powershell
  New-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' `
    -Name LocalAccountTokenFilterPolicy -Value 1 -PropertyType DWord -Force
  ```

- 或者：关闭该映射的「在 B 上同步防火墙规则」，自行在 B 上放行端口。

界面在检测到权限错误时会直接显示这段修复命令，可一键复制。

### 3.2 规则命名与清理

- 规则名固定为 `TunnelDesk-<映射ID>`，分组 `TunnelDesk`，出入站各一条。
- **停用映射或关闭同步都不会删除 B 侧规则**：只要映射记录还在，规则就保留。停用只停止 A 侧监听，关闭同步只是不再自动补建 / 修复。只有删除映射、或把目标改为非 B 时，才清理对应规则。
- 修改目标端口后，对账会比较规则的本地端口 / 方向 / 协议 / 启用状态；不一致时先删同名规则再重建。即使改端口时 SSH 离线，重连后的对账也会修正。
- **只有目标地址为 `localhost` / `127.0.0.1` / `::1` 时才在 B 上创建规则**；填其它 IP 或域名表示「B 可达的第三方」，B 上不开放端口，也不会修改那台主机的防火墙（见 `docs/manual/protocol-support-guide.md`）。
- 启动、重连、手动「立即对账」时会列出所有 `TunnelDesk-*` 规则，删除不属于任何映射记录的孤儿规则，因此不会越积越多；另有 1 小时低频兜底对账，用于清理崩溃 / 断电后遗留的规则。
- 程序只操作带该前缀/分组的规则，不会误删系统或其他软件的规则。

---

## 4. Azure Bastion 场景

需求明确 **不能修改 Azure VM 的相关配置**（NSG、Bastion、入站规则），因此 TunnelDesk 不依赖任何新增入站端口。v0.2 起程序内置两种连接方式：

**方式一（推荐，v0.2 新增）：程序托管的 Azure Bastion**

1. 在「连接管理 → Azure Bastion」保存三个值：Bastion 名称、资源组、VM 资源 ID，以及可选的 RDP 账号/密码。
2. 新建主机时选择「Azure Bastion」。地址与端口由程序固定为 `127.0.0.1:50022`，不允许编辑。
3. 程序会自动执行并托管：

   ```powershell
   az network bastion tunnel `
     --name <bastion-name> `
     --resource-group <resource-group> `
     --target-resource-id <vm-resource-id> `
     --resource-port 22 `
     --port 50022
   ```

4. 隧道就绪后自动完成首次密码换密钥；此后 SSH、端口映射、内网代理都复用这条隧道。
5. 「远程桌面」按钮会临时建立 3389 隧道并打开 `mstsc`；RDP 账号与密码自动预填，不需要重新输入。

前提：A 上安装 Azure CLI（≥ 2.32）并执行过 `az login`，`az` 在 PATH 中；Bastion 为标准 SKU 且已启用 native client。

> 三个 Bastion 参数只保存在 `%APPDATA%\TunnelDesk\config.json`，不会进入仓库、日志或诊断输出；配置卡片默认打码显示。RDP 密码只以 Windows DPAPI 密文保存。
>
> 该路径已在真实 Azure 环境中实测通过：`--resource-port 22 --port 50022` 建立后，TunnelDesk 以 `127.0.0.1:50022` 正常连接，端口映射与内网代理同时可用。

**方式二：SSH 直连（原有行为）**

A 能直连 B:22 时，直接选择「SSH 直连」，填写 B 的地址与 `22`。若仍想用外部 `.bat` 手动起 Bastion 隧道，也可以选择 SSH 直连并填写 `127.0.0.1:50022`，行为与 v0.1 完全一致。

### 4.1 VM 电源控制（启动 / 关闭并释放）

「连接管理 → Azure Bastion → VM 电源」提供与 Azure 门户「启动 / 停止」等价的控制面操作，位置就在 50022 隧道区块下方。

| 操作 | 对应命令 | 说明 |
| --- | --- | --- |
| 启动 VM | `az vm start --ids <VM 资源 ID>` | 门户的「启动」 |
| 关闭并释放 | `az vm deallocate --ids <VM 资源 ID>` | 门户的「停止」：释放计算资源、停止计算计费，磁盘仍计费 |

行为要点：

- **关闭并释放**会先读一次电源状态（只读、无副作用），确认确实需要关机后才断开 SSH、停止 50022 隧道、关闭全部远程桌面，再调用电源命令；本机端口映射监听保持绑定（现有设计），连接会被立即拒绝。**若电源命令失败而 VM 仍在运行，程序会把刚才断开的隧道与 SSH 恢复回来**，不会把你留在断线状态。
- **启动 VM** 在 VM 真正进入运行状态后自动恢复 50022 隧道（最多重试 3 次、间隔 10 秒，因为 Windows 起来后 sshd 可能还没就绪）；隧道就绪后沿用现有链路自动恢复 SSH、映射监听与防火墙对账。`自动启动 50022` 关闭时不会自动恢复，需要手动点「启动 50022」。
- **VM 处于停机状态时**程序不会自动拉起隧道；创建主机、连接、测试、远程桌面、启动 50022、一键停止并重连等依赖隧道的入口会直接提示「VM 当前已关机」。这个拦截结果带 5 分钟时效：过期后会先实时复核一次再拒绝，所以你在门户里手动开机后最多几分钟就能正常连接，不需要手动刷新。隧道意外退出时也会先读一次电源相位——VM 已被外部停机就直接停止重连，不空转刷日志。
- 电源状态只保存在内存，不写入 `config.json`；修改 Bastion 目标或重置配置会清空全部电源状态。状态读取依赖 `az vm get-instance-view`，在门户里被外部停机后需要点「刷新状态」更新。
- 电源命令本地超时（10 分钟）时相位会置为「未知」并提示刷新：Azure 侧可能仍在执行，程序不会替你断言结果。
- 「关闭并释放」仅在 VM 状态为「运行中」时可用，且始终二次确认；「启动 VM」首次点击会给出一次权限提醒，确认后不再弹出；权限不足失败或换了一台 VM 后，提醒会重新出现。

#### 权限自检

程序**不做自动权限探测**（Azure 没有 start / deallocate 的 dry-run，自动探测存在误判风险）。开机与关机需要当前 `az login` 账号在这台 VM 上具备 `Microsoft.Compute/virtualMachines/start/action` 与 `…/deallocate/action`（虚拟机参与者、参与者或所有者角色均包含）。界面内「权限自检说明」可展开，三条命令与判据：

```bat
:: 1. 确认当前 az 账号
az account show --query user.name -o tsv

:: 2. 查看该账号在这台 VM 上的角色（出现 Contributor / Owner / Virtual Machine Contributor 即具备）
az role assignment list --assignee <上一步输出的账号> --scope <VM 资源 ID> -o table

:: 3. 读取电源状态（零风险；能输出 PowerState/running 说明读权限正常）
az vm get-instance-view --ids <VM 资源 ID> --query "instanceView.statuses[?starts_with(code,'PowerState/')].code" -o tsv
```

权限不足时命令会**立刻失败且 VM 状态不变**，因此直接点一次「启动 VM」也是安全的验证方式；界面会把 `AuthorizationFailed` 翻译成可操作提示（缺哪个 action、该授什么角色、或换账号 `az login`）。

界面上的几个细节：

- **账号输入框**：展开「权限自检说明」后可以把第一步的输出填进去，下面的命令会带上它。账号只保留在当前页面会话，刷新即清空，不写入配置、不下发后端；RDP 账号与它无关。输入内容限制为字母、数字、`@`、`.`、`_`、`-` 且不能以 `-` 开头，最多 128 字符；需要账号的那条命令在账号为空时复制按钮不可用，避免复制出无法执行的命令。
- **复制自动替换**：命令里显示的 `<VM 资源 ID>` 只是占位符，点「复制」会换成真实值，可直接粘到终端运行。
- **验证通过后不再打扰**：启动与释放都真正执行过 `az` 电源命令并成功后，本机会记下「已验证可开关机」，此后隐藏自检说明、点击「启动 VM」也不再弹首次提醒。记录绑定到当前配置的 VM：把 Bastion 配置改成另一台 VM 后记录自动失效；若之后某次操作因权限不足失败，记录会被清除，自检说明与首次提醒重新出现。记录按服务端进程代号结算，TunnelDesk 重启不会漏记或重复记账。
- 记录只存在本机浏览器（`localStorage`），不写入 `config.json`；换浏览器或清空站点数据后需要重新验证一次。

---

## 5. 界面与功能

| 页面 | 内容 |
| --- | --- |
| 概览 | 链路健康、在线时长、实时吞吐曲线、两个业务的独立指标、最近事件（可打开完整运行日志） |
| 端口映射 | 映射卡片、新建/编辑抽屉、端口占用校验、自动挑选空闲端口、启停开关、单映射流量、分组折叠与拖拽排序 |
| 映射一览 | 按分组平铺列出映射名与访问地址，本地绑定一键复制为 `127.0.0.1:端口`（IPv6 回环等其它绑定原样复制），适合快速粘贴到浏览器或远程桌面客户端 |
| 内网代理 | 总开关、代理地址复制、PAC 白名单分流、B 侧连通性探测、使用示例、实时请求日志（可按失败过滤） |
| 连接管理 | 主机信息、密钥与指纹、连接/断开/测试、防火墙规则对账与权限修复提示；Azure Bastion 配置、50022 隧道状态/诊断、远程桌面、VM 电源（启动 / 关闭并释放、电源状态、权限自检说明） |
| 设置 | 深/浅主题、自动重连、日志保留条数、数据目录与备份说明 |

实时指标通过 SSE 每秒推送一次，不做轮询；页面切换与抽屉使用 150–250ms 的过渡，支持 `prefers-reduced-motion`。若实时流中断，侧栏会出现「实时连接中断，正在重连…」提示，避免把过期数字当成实时状态。

配置变更（新建 / 编辑 / 启停映射、分组操作、代理与设置变更）会写审计日志；B 侧防火墙对账在这些操作之后异步执行，不再阻塞接口返回，因此规则可能比页面上的映射晚一两秒出现，属正常表现。

### 5.1 端口映射分组

映射较多时，可以在新建/编辑抽屉的「分组」里填写分组名，也可以从「数据库、远程桌面、Web、文件共享、其他」中直接选择。列表会按分组折叠展示：

- 点击分组标题展开 / 收起；展开状态记在浏览器本地，工具栏另有「全部展开 / 全部收起」。
- 卡片可以直接拖到其他分组（包括「未分组」）换组，也可以拖到折叠分组的标题上，不必先展开。
- 拖动分组标题左侧的握把调整分组顺序，松手即保存。
- 分组标题右侧可重命名或删除分组。删除分组只会把组内映射退回「未分组」，不会删除映射、停止监听或清理 B 侧防火墙规则。
- 搜索时暂时平铺显示匹配结果，并在卡片上标出所属分组。
- 分组名最长 24 个字符，首尾空白会被去掉；留空表示「未分组」，固定排在最后。
- 旧版本创建的映射没有分组字段，读取时会自动归入「未分组」；监听、隧道和 B 侧防火墙规则都保持不变，配置文件在下次保存时自动补齐新字段。

---

## 6. 安全模型

- 控制台与 REST API **只监听 `127.0.0.1`**，并校验 `Host` / `Origin`，避免 DNS rebinding 与跨站写操作。
- 首次配置使用密码登录，仅用于安装公钥；密码只存在于当次请求内存，不写配置、不写日志。
- 私钥保存在 `%APPDATA%\TunnelDesk\keys\`，Windows 下继承用户 ACL；程序启动时校验文件存在。
- 主机指纹在首次连接时记录（TOFU），展示在「连接管理」中；当前版本不做指纹变更阻断，迁移主机时请人工核对。
- 端口映射默认只绑定 `127.0.0.1`；代理默认只允许本机，开启「局域网访问」才会绑定 `0.0.0.0`。
- 远程命令通过 SSH `exec` + PowerShell `-EncodedCommand` 下发，避免引号注入；所有命令有超时与退出码检查。
- Azure Bastion 的三个参数（Bastion 名称、资源组、VM 资源 ID）只保存在本机配置目录，日志、错误与诊断输出统一替换为 `***`；配置卡片默认打码。
- VM 电源操作是 ARM 控制面动作，不修改 VM / NSG / Bastion 的任何配置；只调用 `az vm get-instance-view`、`az vm start`、`az vm deallocate` 三条命令，且一律以参数数组下发。
- 三条电源路由除既有的 `Host` / `Origin` 校验外，还要求连接本身来自回环地址（`127.0.0.1` / `::1`）：控制台被显式绑定到 `0.0.0.0` 时，伪造 `Host` 头也无法触发电源操作。
- 电源状态与权限错误只驻留内存并随快照下发，不写入 `config.json`；`az` 是否存在用 `where.exe` / `which` 探测，不解析本地化错误文案（中文 Windows 下 `cmd.exe` 的提示是 GBK 编码，无法可靠匹配）。
- RDP 密码只以 Windows DPAPI（CurrentUser）密文保存，`.rdp` 文件只写入密文对应的十六进制 blob，不落明文；程序退出时删除临时 `.rdp`。
- 日志对 `password` / `token` / `secret` / `apiKey` / `--password` / `Bearer` 与 PEM 私钥块自动脱敏；每条日志压缩为单行并限制 600 字符，远程命令的原始多行输出不会再淹没日志。

---

## 7. 数据与备份

| 内容 | 路径 |
| --- | --- |
| 配置 | `%APPDATA%\TunnelDesk\config.json`（含 Azure Bastion 配置与 DPAPI 密码密文） |
| 私钥 | `%APPDATA%\TunnelDesk\keys\` |
| 运行日志 | `%APPDATA%\TunnelDesk\logs\tunneldesk-YYYY-MM-DD.log`（一行一条，按天滚动，保留 7 天） |
| 临时远程桌面文件 | `%APPDATA%\TunnelDesk\rdp\`（会话结束/程序退出时删除） |
| 覆盖数据目录 | 环境变量 `TUNNELDESK_DATA_DIR`（测试/便携模式） |

配置采用「临时文件 + rename」原子写入；读取失败会备份为 `config.json.corrupt-<时间戳>` 并回退默认值。

迁移到另一台 A：复制整个 `TunnelDesk` 目录，重新确认 B 的主机指纹即可。删除该目录会同时清除密钥、映射与代理设置；B 上的 `TunnelDesk-*` 防火墙规则可在删除映射时自动清理，或手动通过「立即对账」清理。

---

## 8. 工程结构

```
tunneldesk/
├─ server/                 Node + TypeScript 后端
│  ├─ src/
│  │  ├─ app.ts            应用服务：主机、映射、代理、快照聚合
│  │  ├─ api/server.ts     REST + SSE + 静态资源
│  │  ├─ ssh/              link（状态机/重连）、provision、keys、client
│  │  ├─ bastion/          az 隧道、RDP、DPAPI、打码、配置校验、VM 电源控制
│  │  ├─ forward/          本地监听与 direct-tcpip 转发
│  │  ├─ proxy/            HTTP / CONNECT 代理、探测、日志
│  │  ├─ firewall/         规则下发、对账、孤儿清理
│  │  ├─ config/           配置存储（原子写、校验、迁移）
│  │  └─ util/             日志、端口、路径
│  └─ test/                Vitest 单元测试
├─ web/                    React 18 + Vite 前端（无 UI 库）
│  ├─ src/pages/           概览 / 端口映射 / 映射一览 / 内网代理 / 连接管理 / 设置
│  ├─ src/ui.tsx           自研组件（按钮、抽屉、图表、开关等）
│  ├─ src/styles.css       设计系统与响应式样式
│  └─ src/icons.tsx        自绘 SVG 图标
├─ tools/                  mock SSH 服务端、演示服务、E2E / 阶段二验证脚本
├─ docs/specs/             设计规格
├─ docs/plans/             实施计划
├─ docs/manual/            使用说明与验收清单
└─ start.cmd               双模式启动脚本（clean / run）
```

---

## 9. 开发与验证

```bat
npm test                    :: 后端单元测试（Vitest）
npm run typecheck           :: 前后端 TypeScript 检查
npm run build               :: 构建前端静态资源 + 后端 dist
npm run dev:server          :: 后端开发模式（tsx watch）
npm run dev:web             :: 前端 Vite 开发服务器（代理 /api 到 19000）
```

### 本地端到端验证（无需真实 B）

```bat
:: 三个终端分别启动
node tools\demo-target.mjs --port 18080
node tools\mock-ssh-server.mjs --port 2222
set TUNNELDESK_DATA_DIR=%TEMP%\td-e2e && node server\dist\index.js --port 19000

:: 第四个终端
node tools\e2e-smoke.mjs
```

覆盖内容：密码换密钥、密钥登录、端口映射转发、HTTP 代理转发、B 侧探测、防火墙规则创建、删除映射后的规则清理。

模拟服务只用于开发验证，不会进入生产路径。真实环境请按第 3、4 节在 B 上验证一次 RDP/HTTP 与内网域名。

### 阶段二本地验证（2026-11-10，非真实环境）

`node tools/phase2-verify.mjs` 会在隔离端口自动启动 mock B、演示服务与控制台，跑完自动清理。验证记录分三级：

| 标记 | 含义 | 本阶段覆盖 |
| --- | --- | --- |
| `[local-real]` | 本机真实客户端 + 真实协议栈 | HTTP、HTTPS/TLS（自签证书）、真实 git 生成的二进制流、TCP 大包与字节完整性 |
| `[mock]` | 链路级 / 夹具验证 | SVN、SQL Server、MySQL 的字节透传与长连接；F1 判定与对账；新增单测 |
| `[real-env]` | 真实内网 B + 真实服务端 | **本阶段未执行**，请按 `docs/manual/phase2-acceptance-checklist.md`（V-1~V-11）验收 |

```bat
npm test                        :: 11 个文件 / 111 项，全部通过
npm run typecheck               :: 前后端通过
npm run build                   :: 前端 Vite + 后端 tsc 通过
node tools/phase2-verify.mjs    :: 本地端到端 + 原有 12 项 E2E 回归
```

结果：本地检查 27 项全部通过，其中原有 E2E 冒烟 12 项亦全部通过。**1 项跳过**：Git 的完整 clone/push 需要 git-daemon 或 Smart HTTP，本机 PortableGit 不提供，留到真实环境验收（HTTPS/TLS 已用本机 `openssl` 自签证书实测通过）。

> **阶段二的真实环境未验证**。下表只记录此前 v0.2 已实测项目；阶段二未实测项不写入该表。协议用法见 `docs/manual/protocol-support-guide.md`，真实环境验收清单见 `docs/manual/phase2-acceptance-checklist.md`。

### 优化验证（2026-11-11，非真实环境）

本轮针对交互延迟、防火墙执行效率、日志可见性与文案一致性做了优化，验证方式与结果：

| 项目 | 手段 | 结果 |
| --- | --- | --- |
| 单元测试 | `npm test` | 11 个文件 / 111 项全部通过（新增 `runtime-ops.test.ts` 21 项） |
| 类型与构建 | `npm run typecheck`、`npm run build` | 通过 |
| 本地端到端 | `node tools/phase2-verify.mjs` | 27 项通过 + 1 项跳过（Git daemon），含原有 12 项 E2E 回归 |
| 接口自检 | 临时数据目录启动控制台，检查 `/api/state`、`/api/logs`、`/api/events`、`/proxy.pac` | 快照含 `version`，日志接口返回全量缓冲，SSE 帧正常，PAC 正常 |
| 日志落盘 | 同上，检查 `logs/tunneldesk-YYYY-MM-DD.log` | 按天生成，本地时间戳，密码类字段已脱敏 |
| `-Group` 等价性 | 本机 PowerShell 对比 `Get-NetFirewallRule -Group <组名>` 与属性过滤 | 两种写法返回数量一致（52 = 52），下推过滤语义成立 |

**未在本轮验证的部分**：批量下发脚本、删除非活动主机时的临时连接清理，都依赖真实 Windows B。mock SSH 只能验证脚本文本与解析逻辑，真实执行请按下列步骤自查：

1. 连接 B 后打开「连接管理」→「立即对账」：日志应出现一条 `已放行 B 端口 …` 或「规则已同步」，且不再逐条刷屏。
2. 删除一条映射：应在 1 秒内返回，随后日志出现「已删除映射 …」。
3. 配置两台主机，连接 A、删除 B（B 名下有一条映射）：删除应成功，日志出现「删除主机 B 前已清理 1 条规则」；若 B 不可达则出现告警，规则需手动清理。

### VM 电源控制验证（2026-12-08，非真实环境）

| 项目 | 手段 | 结果 |
| --- | --- | --- |
| 单元测试 | `npm test` | 后端 13 个文件 / 212 项 + 前端 1 个文件 / 18 项全部通过（`server/test/vm-power.test.ts` 77 项、`web/test/vm-power.test.ts` 18 项） |
| 类型与构建 | `npm run typecheck`、`npm run build` | 前后端通过 |
| 接口自检 | 临时数据目录 + 示例值 Bastion 配置启动控制台（本机未安装 `az`） | `/api/state` 含 `bastion.vm`；`/api/bastion/vm/refresh` 返回友好提示「未找到 Azure CLI（az）」；`/api/bastion/vm/start` 返回 202 且失败后 `operation` 清空；非法 `Origin` 的写操作返回 403 |
| 界面实测 | 浏览器打开「连接管理」 | VM 电源区块渲染正确；「关闭并释放」在非运行状态禁用；账号为空时需要账号的命令复制按钮禁用，填入后复制内容含真实资源 ID；首次点击「启动 VM」弹出权限提醒；「已验证」记录绑定当前 VM，换一台 VM 后自检说明重新出现 |
| 代码审查 | 规范 / 规格 / 功能与并发风险三轴 | 修复 4 个高风险问题：验证标记不随 VM 变更失效、关机先断连接后失败无法恢复、配置变更后电源状态残留、并发读取覆盖新相位；另补齐超时、取消、诊断脱敏与前端测试 |

**未在本轮验证的部分**：真实 Azure 环境下的启动 / 释放、启动后隧道与 SSH 自动恢复、关闭后隧道与远程桌面的清理、权限不足时的提示文案、关机失败后的隧道恢复，以及 `az vm get-instance-view` 的真实返回结构。验收步骤见 `docs/manual/vm-power-acceptance-checklist.md`（V-1~V-10）。

### 真实环境验证（2026-11-10）

在真实 Windows 环境下完成了一次端到端验收，以下项目均已实测通过：

| 项目 | 结果 |
| --- | --- |
| Azure Bastion 接入 | `az network bastion tunnel --resource-port 22 --port 50022` 建立后，控制台以 `127.0.0.1:50022` 正常连接，无需改动 VM / NSG / Bastion |
| 端口映射 | A 本地监听端口 → B 侧目标端口端到端可用 |
| 内网代理（HTTP / HTTPS CONNECT） | 在 A 的系统代理中填入 `127.0.0.1:8888` 后，网页访问直接成功，请求确实经 B 的 DNS 与网络出口发出 |
| PAC 白名单分流 | 命中白名单的地址走 B，未命中地址保持 A 直连，在真实系统代理设置下生效 |
| 防火墙规则生命周期 | 此前已在局域网真实主机上验证：创建映射生成入站/出站规则，删除映射后规则全部清理 |

尚未覆盖的部分（SOCKS5 / UDP、反向映射、多主机并行、指纹变更阻断等）见第 10 节。

---

## 10. 已知限制（v0.2）

- 代理仅支持 HTTP 与 HTTPS CONNECT，**不支持 SOCKS5 / UDP**。
- PAC 白名单只支持固定 IPv4 精确匹配，单次最多 200 个，不支持域名、网段或端口；PAC 只对遵循系统代理设置的程序生效，并可能被浏览器缓存。
- 仅支持「A → B」方向，不做反向映射。
- 无系统托盘、无开机自启、无安装包与自动更新。
- 单用户、单活动主机；多主机配置会保留，但同时只连接一台。
- Azure Bastion 只支持**一套全局配置、一台 VM**；不提供多 VM 切换。
- VM 电源控制只提供「启动」与「关闭并释放」（等同门户「启动 / 停止」），**不提供重启**，也不提供「停止但不释放」（`az vm stop`）。
- 程序不做 VM 电源权限的自动探测；权限由使用者按 4.1 的手顺自证，失败时给出可操作提示。
- 电源状态每次从 `az` 实时读取；在门户等外部途径停机后，卡片上的相位可能过期，需要点「刷新状态」。
- 程序退出时不会取消已经发出的电源命令：本地 `az` 进程可能继续运行到结束，Azure 侧的操作也不会因为 TunnelDesk 退出而停止。退出前请确认没有进行中的开关机。
- 远程桌面与 DPAPI 加密仅支持 Windows；RDP 会话依赖 3389 隧道，关闭 TunnelDesk 后桌面会断开。
- 主机指纹仅首次记录并展示，不做变更告警。
- 自动化回归仍以 mock SSH 服务端为主；真实环境已完成的验证范围见第 9 节「真实环境验证」。
- 若 B 的 OpenSSH 禁用了密码登录，当前版本需手动导入密钥后编辑配置（界面暂无「使用已有密钥」入口）。
- **内网代理的 HTTP/1.1 语义不合规**（强制 `Connection: close`、一连接只解析一次请求头），依赖连接复用或 WebDAV 扩展方法的客户端经代理可能失败，典型现象是 SVN `commit` 失败而 `checkout` / `update` 正常。阶段二按需求约定**不修复**，此类场景请使用端口映射。
- 端口映射基于 `socket.pipe()`，客户端发完数据立即 TCP 半关闭并期待回包的边缘用法会丢失回包；真实协议均在收到响应后才关闭，不受影响。
- SQL Server 命名实例 `HOST\INSTANCE` 依赖 UDP 1434 SQL Browser，不支持；请使用显式 TCP 端口与 `host,port` 连接串。
- 阶段二的能力矩阵、使用侧适配与验收清单见 `docs/manual/protocol-support-guide.md`、`docs/manual/phase2-acceptance-checklist.md`。

---

## 11. 故障排查

| 现象 | 处理 |
| --- | --- |
| 提示「Access is denied / 拒绝访问」 | B 的远程会话没有管理员令牌，按 3.1 执行一次注册表修复，或关闭该映射的防火墙同步 |
| 映射显示「本地端口已被占用」 | 在编辑抽屉中换一个端口；「新建映射」会自动挑选 13389 起的空闲端口 |
| 连接一直「重连中」 | 检查 A→B 的 SSH 端口；Bastion 方式下确认 50022 隧道处于「就绪」，未就绪时先点「启动 50022」 |
| 提示「未找到 Azure CLI（az）」 | 在 A 上安装 Azure CLI（≥ 2.32），确认 `az` 在 PATH 中，必要时重开启动窗口 |
| 提示「Azure CLI 未登录」 | 在命令行执行 `az login`；多订阅时用 `az account set` 选择正确订阅后重试 |
| VM 电源提示权限不足（AuthorizationFailed） | 按 4.1「权限自检」确认当前 `az` 账号在这台 VM 上的角色；缺少时让管理员授予「虚拟机参与者 / 参与者」，或换有权限的账号 `az login` 后重试 |
| 连接 / 测试 / 远程桌面提示「VM 当前已关机」 | 在「连接管理 → Azure Bastion → VM 电源」点「启动 VM」，VM 运行后隧道与 SSH 会自动恢复 |
| VM 已在门户被停机，但卡片仍显示「运行中」 | 点「刷新状态」重新读取；程序不会自动探测外部电源变化 |
| 提示「端口 50022 被 xxx(PID) 占用」 | 点击配置卡片里的「一键停止并重连」；若确认是其他程序，先关闭它再启动 |
| 50022 隧道反复重连后停止 | 点「az 诊断输出」查看最近 200 行输出（已打码），确认 az 登录、订阅与 VM 资源 ID |
| 点「远程桌面」没有弹窗 | 确认 `mstsc.exe` 可用、3389 隧道能就绪；错误会以 toast 和诊断输出给出 |
| 远程桌面对话框仍要求输密码 | 在 Bastion 配置里保存 RDP 账号与密码；密码密文换 Windows 账号/机器后无法解密，需要重新填写 |
| 代理能开但访问 502 | 目标地址需从 **B** 侧可达；用「连通性测试」验证，注意内网 DNS 只在 B 上生效 |
| 密钥登录失败（All configured authentication methods failed） | B 的 `authorized_keys` 可能带 UTF-8 BOM，或管理员账号没有写入 `administrators_authorized_keys`；在 B 上用管理员 PowerShell 以无 BOM 方式重写公钥，并写入 `administrators_authorized_keys` 后修正权限 |
| 浏览器提示需要认证/无法使用代理 | 确认客户端走的是 HTTP 代理而非 SOCKS；HTTPS 站点需允许 CONNECT |
| 配了 PAC 但白名单 IP 仍直连 | 确认代理总开关已启用、IP 填写的是 URL 中的主机地址、Windows 已选「使用设置脚本」，并重启浏览器清除 PAC 缓存 |
| 想彻底清理 | 删除所有映射（自动清理 B 规则）→ 删除主机 → 退出程序 → 删除 `%APPDATA%\TunnelDesk` |

---

## 12. 许可

MIT（个人自用项目）。
