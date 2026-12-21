import { useEffect, useRef, useState } from "react";
import type { SkinViewer } from "skinview3d";

interface SkinViewer3DProps {
  /// 64×64 皮肤纹理地址；mc-heads 的 `/skin/<uuid>` 直出 PNG 且带 CORS 头，可直接喂给 three 的贴图加载器。
  skinUrl: string;
  /// skinview3d 的模型名：`default` 是经典（粗手臂），`slim` 是细手臂。
  /// 默认 auto-detect：按纹理透明布局推断模型。细臂贴图的 arm 区域多出的一列是透明的，
  /// 当作粗臂渲染时基底层材质不透明，会把透明像素的黑色 RGB 画成黑块。
  model?: "default" | "slim" | "auto-detect";
  capeUrl?: string | null;
  nameTag?: string;
  showNameTag?: boolean;
  showCape?: boolean;
  height?: number;
  className?: string;
}

const SKIN_FAILED_FALLBACK = "/skins/default.png";

/// 3D 皮肤预览：外层只管挂载/销毁，贴图与开关都通过 props 同步。
/// three 与 skinview3d 体积大且只有账户详情用到，首次进入详情时再按需加载。
export function SkinViewer3D({
  skinUrl,
  model = "auto-detect",
  capeUrl = null,
  nameTag = "",
  showNameTag = true,
  showCape = true,
  height = 340,
  className,
}: SkinViewer3DProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<SkinViewer | null>(null);
  const [viewerGeneration, setViewerGeneration] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let instance: SkinViewer | null = null;
    let observer: ResizeObserver | null = null;
    let canvas: HTMLCanvasElement | null = null;
    const width = host.clientWidth || 280;

    void import("skinview3d")
      .then(({ IdleAnimation, SkinViewer: Viewer }) => {
        if (disposed) return;
        canvas = document.createElement("canvas");
        canvas.className = "skin-canvas";
        host.appendChild(canvas);

        instance = new Viewer({ canvas, width, height });
        instance.autoRotate = true;
        instance.autoRotateSpeed = 0.6;
        instance.animation = new IdleAnimation();

        // 尺寸变化必须走 setSize：分别赋值 width/height 会让相机 aspect 停在初始值，模型被拉长。
        observer = new ResizeObserver(() => {
          instance?.setSize(host.clientWidth || width, height);
        });
        observer.observe(host);
        viewerRef.current = instance;
        setViewerGeneration((value) => value + 1);
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      observer?.disconnect();
      instance?.dispose();
      viewerRef.current = null;
      canvas?.remove();
    };
  }, [height]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewerGeneration === 0) return;
    let cancelled = false;
    viewer.loadSkin(skinUrl, { model }).catch(() => {
      // 纹理取不到时退回默认皮肤，避免留一块空白画布。
      if (!cancelled) void viewer.loadSkin(SKIN_FAILED_FALLBACK, { model });
    });
    return () => {
      cancelled = true;
    };
  }, [viewerGeneration, skinUrl, model]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewerGeneration === 0) return;
    if (showCape && capeUrl) {
      void viewer.loadCape(capeUrl).catch(() => undefined);
      return;
    }
    viewer.loadCape(null);
  }, [viewerGeneration, capeUrl, showCape]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || viewerGeneration === 0) return;
    viewer.nameTag = showNameTag ? nameTag : null;
  }, [viewerGeneration, nameTag, showNameTag]);

  return <div className={`skin-viewer${className ? ` ${className}` : ""}`} ref={hostRef} />;
}
