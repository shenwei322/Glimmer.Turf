export type Loader = "Vanilla" | "Fabric" | "Forge" | "OptiFine" | "LiteLoader";

export const loaderLabel: Record<Loader, string> = {
  Vanilla: "原版",
  Fabric: "Fabric",
  Forge: "Forge",
  OptiFine: "OptiFine",
  LiteLoader: "LiteLoader",
};

export interface Account {
  id: string;
  name: string;
  type: "微软账户" | "离线账户" | "第三方账户";
  uuid: string;
  tone: number;
  active?: boolean;
  status?: string;
}

export type DownloadKind = "game" | "mod" | "shader" | "modpack" | "resourcepack" | "datapack";

export const LAUNCH_STEPS: [number, string][] = [
  [30, "正在检查版本文件"],
  [60, "正在检测 Java"],
  [85, "正在构建启动参数"],
  [100, "正在启动 Java 进程"],
];

export interface RunningGame {
  id: string;
  versionId: string;
  loader: Loader;
  pid: number;
  startedAt: number;
  /// 实例真实图标；原版或未设置时为 null，由 InstanceIcon 按加载器兜底。
  iconUrl?: string | null;
  /// 实例对应的 Minecraft 版本（Fabric 实例的版本号通常不同于实例名）。
  gameVersion?: string;
  /// 后端原始加载器名（原版 / Fabric / Quilt / Forge / NeoForge），用于图标与标签。
  loaderName?: string;
}
