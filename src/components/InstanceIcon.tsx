import { useState } from "react";

interface InstanceIconProps {
  version: string;
  iconUrl?: string | null;
  loader?: string | null;
  size: number;
}

/// 素材来自红河素材站（honghemc.cn）的 Minecraft 图标库，透明 PNG 原图放在 public/。
/// 后端 loader_of 返回 "原版" / "Fabric" / "Forge" / "NeoForge" / "Quilt"，
/// 首页把加载器归一成 "Vanilla" / "Fabric" / "Forge"；两种写法都认。
const LOADER_ICONS: Record<string, string> = {
  fabric: "/instances-icons/anvil.png",
  forge: "/instances-icons/anvil.png",
  neoforge: "/instances-icons/anvil.png",
  quilt: "/instances-icons/loom.png",
  vanilla: "/version-icons/grass-block.png",
  原版: "/version-icons/grass-block.png",
};

/// 实例图标：优先实例自定义图标，加载失败或未设置时按加载器取方块。
/// 记住失败的是哪个地址而不是布尔值，换一个 iconUrl 后会重新尝试加载。
export function InstanceIcon({ iconUrl, loader, size }: InstanceIconProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const key = (loader ?? "").trim().toLowerCase();
  const fallback = LOADER_ICONS[key] ?? "/instances-icons/anvil.png";

  if (!iconUrl || failedUrl === iconUrl) {
    return <img className="inst-icon" src={fallback} alt="" width={size} height={size} />;
  }

  return (
    <img
      className="inst-icon"
      src={iconUrl}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailedUrl(iconUrl)}
    />
  );
}
