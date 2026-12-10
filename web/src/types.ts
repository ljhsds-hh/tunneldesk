export type LinkState =
  | 'idle'
  | 'connecting'
  | 'authenticating'
  | 'online'
  | 'reconnecting'
  | 'offline'
  | 'error';

export type ConnectionType = 'ssh' | 'azure-bastion';

export interface HostConfig {
  id: string;
  name: string;
  connectionType: ConnectionType;
  host: string;
  port: number;
  username: string;
  keyPath: string;
  keyComment: string;
  hostKeyFingerprint: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BastionPublicProfile {
  name: string;
  resourceGroup: string;
  targetResourceId: string;
  rdpUsername: string;
  hasRdpPassword: boolean;
  autoStartTunnel: boolean;
  rdpUseAllMonitors: boolean;
  updatedAt: string;
}

export type TunnelPhase = 'idle' | 'starting' | 'ready' | 'restarting' | 'failed';

export interface PortOwnerInfo {
  pid: number;
  name: string;
}

export interface BastionTunnelState {
  phase: TunnelPhase;
  localPort: number;
  resourcePort: number;
  pid: number | null;
  since: string | null;
  lastError: string | null;
  restartAttempt: number;
  portOwner: PortOwnerInfo | null;
  diagnostics: string[];
}

export interface RdpSessionInfo {
  id: string;
  localPort: number;
  pid: number | null;
  state: 'starting' | 'ready' | 'failed';
  startedAt: string;
  lastError: string | null;
}

export type VmPowerPhase = 'unknown' | 'starting' | 'running' | 'stopping' | 'stopped' | 'deallocated';

export type VmPowerOperation = 'start' | 'deallocate';

export interface VmPowerCompleted {
  /** 产生这条结果的服务端进程标识；重启后 seq 从 1 重新计数，前端据此重置游标。 */
  bootId: string;
  /** 每次电源操作结束递增；前端据此判断这条结果是否已经处理过。 */
  seq: number;
  action: VmPowerOperation;
  /** 是否真正执行了 az 电源命令；被跳过时为 false。 */
  executed: boolean;
  ok: boolean;
  authorizationFailed: boolean;
}

export interface VmPowerSnapshot {
  phase: VmPowerPhase;
  operation: VmPowerOperation | null;
  /** 上一个操作被打断后的收尾状态；期间不接受新操作。 */
  draining: boolean;
  lastCompleted: VmPowerCompleted | null;
  checkedAt: string | null;
  lastError: string | null;
  authorizationFailed: boolean;
}

export interface BastionSnapshot {
  profile: BastionPublicProfile | null;
  tunnel: BastionTunnelState;
  rdpSessions: RdpSessionInfo[];
  vm: VmPowerSnapshot;
}

export interface MappingRuntime {
  listening: boolean;
  activeConnections: number;
  totalConnections: number;
  bytesIn: number;
  bytesOut: number;
  rateIn: number;
  rateOut: number;
  lastError: string | null;
  /** 因开机策略没有自动监听，等待手动启动。 */
  suppressed: boolean;
}

export interface Mapping {
  id: string;
  name: string;
  hostId: string;
  bindAddress: string;
  localPort: number;
  targetHost: string;
  targetPort: number;
  enabled: boolean;
  autoStart: boolean;
  syncFirewall: boolean;
  /** 是否显式允许 B 侧防火墙对局域网放行目标端口；默认 false（仅回环）。 */
  allowLanAccess: boolean;
  /** 分组名；空字符串表示「未分组」。 */
  group: string;
  createdAt: string;
  updatedAt: string;
  runtime: MappingRuntime;
}

export interface ProxyRuntime {
  running: boolean;
  error: string | null;
  activeConnections: number;
  totalRequests: number;
  bytesIn: number;
  bytesOut: number;
  rateIn: number;
  rateOut: number;
  /** 因开机策略没有自动启动，等待手动启动。 */
  suppressed: boolean;
}

export type ProxyRoutingMode = 'all' | 'whitelist';

export interface ProxySettings {
  enabled: boolean;
  bindAddress: string;
  port: number;
  allowLan: boolean;
  logLimit: number;
  routingMode: ProxyRoutingMode;
  whitelist: string[];
  runtime: ProxyRuntime;
}

export interface FirewallRule {
  name: string;
  mappingId: string;
  direction: string;
  enabled: boolean;
  port: number | null;
  protocol: string | null;
  remoteAddress: string | null;
}

export interface ProxyLog {
  id: number;
  at: string;
  method: string;
  target: string;
  status: number | null;
  bytes: number;
  durationMs: number;
  outcome: 'ok' | 'error';
  error?: string;
}

export interface LogEntry {
  id: number;
  at: string;
  level: 'info' | 'warn' | 'error';
  scope: string;
  message: string;
}

export interface AppSnapshot {
  serverTime: string;
  /** Server version, read from the repository root package.json. */
  version: string;
  uptimeMs: number;
  dataDir: string;
  settings: {
    theme: 'dark' | 'light';
    startProxyOnBoot: boolean;
    startMappingsOnBoot: boolean;
    reconnect: boolean;
  };
  link: {
    state: LinkState;
    hostId: string | null;
    hostLabel: string | null;
    endpoint: string | null;
    since: string | null;
    lastError: string | null;
    reconnectAttempt: number;
    fingerprint: string | null;
    hostKeyMismatch: { expected: string; actual: string } | null;
  };
  host: HostConfig | null;
  /** 所有已配置主机；`host` 只是当前活动主机。 */
  hosts: HostConfig[];
  activeHostId: string | null;
  bastion: BastionSnapshot;
  mappings: Mapping[];
  /** 分组展示顺序（不含「未分组」）。 */
  mappingGroupOrder: string[];
  proxy: ProxySettings;
  firewall: {
    rules: FirewallRule[];
    lastReconciledAt: string | null;
    lastError: string | null;
    removedOrphans: number;
  };
  proxyLogs: ProxyLog[];
  logs: LogEntry[];
}
