export interface Appearance {
  /// 主题色（#rrggbb）。
  accent: string;
  /// 背景图片（压缩后的 data URL）；空字符串表示不设置。
  background: string;
}

export const DEFAULT_ACCENT = "#3f9d57";

export const ACCENT_PRESETS = [
  "#3f9d57",
  "#2f80ed",
  "#7b61ff",
  "#e0568a",
  "#e0873f",
  "#2fb3a3",
  "#d9534f",
  "#4b5563",
];

const STORAGE_KEY = "turf.appearance";
const MAX_BACKGROUND_BYTES = 12 * 1024 * 1024;
/// 默认主题色下推导出的可访问强调色，与 index.css :root 的静态回退值一致。
const DEFAULT_ACCENT_STRONG = "#2e713f";
const DEFAULT_ACCENT_HOVER = "#2a683a";

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  const full =
    value.length === 3
      ? value
          .split("")
          .map((char) => char + char)
          .join("")
      : value;
  const parsed = Number.parseInt(full.slice(0, 6), 16);
  if (Number.isNaN(parsed)) return [63, 157, 87];
  return [(parsed >> 16) & 255, (parsed >> 8) & 255, parsed & 255];
}

function mix(hex: string, target: [number, number, number], ratio: number): string {
  const [r, g, b] = hexToRgb(hex).map((channel, index) =>
    Math.round(channel + (target[index] - channel) * ratio)
  );
  return `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

function relativeLuminance(hex: string) {
  const channels = hexToRgb(hex).map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(left: string, right: string) {
  const light = Math.max(relativeLuminance(left), relativeLuminance(right));
  const dark = Math.min(relativeLuminance(left), relativeLuminance(right));
  return (light + 0.05) / (dark + 0.05);
}

function softTintOf(base: string) {
  return mix(base, [242, 245, 242], 0.12);
}

/// 主题色同时承担文字、图标、描边与实心按钮底色。原始浅色/高亮色配白字或叠在强调浅底上
/// 对比度不足，这里保持色相不变、只压暗到白字 ≥ 5.5:1 且浅底文字 ≥ 4.6:1；色板与
/// 浅色底仍使用用户原始 RGB。
function ensureAccentContrast(color: string) {
  if (contrastRatio(color, "#ffffff") >= 5.5 && contrastRatio(color, softTintOf(color)) >= 4.6) {
    return color;
  }
  let low = 0;
  let high = 1;
  for (let step = 0; step < 28; step += 1) {
    const mid = (low + high) / 2;
    const candidate = mix(color, [0, 0, 0], mid);
    if (
      contrastRatio(candidate, "#ffffff") >= 5.5 &&
      contrastRatio(candidate, softTintOf(color)) >= 4.6
    ) {
      high = mid;
    } else {
      low = mid;
    }
  }
  return mix(color, [0, 0, 0], high);
}

interface AccentScale {
  base: string;
  accent: string;
  hover: string;
  deepRgb: string;
}

export function deriveAccentScale(base: string): AccentScale {
  if (base.toLowerCase() === DEFAULT_ACCENT) {
    return {
      base,
      accent: DEFAULT_ACCENT_STRONG,
      hover: DEFAULT_ACCENT_HOVER,
      deepRgb: hexToRgb(mix(DEFAULT_ACCENT_STRONG, [0, 0, 0], 0.25)).join(", "),
    };
  }
  const accent = ensureAccentContrast(base);
  return {
    base,
    accent,
    hover: mix(accent, [0, 0, 0], 0.08),
    deepRgb: hexToRgb(mix(accent, [0, 0, 0], 0.25)).join(", "),
  };
}

export function loadAppearance(): Appearance {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Appearance>;
      return {
        accent: /^#[0-9a-f]{6}$/i.test(parsed.accent ?? "") ? parsed.accent! : DEFAULT_ACCENT,
        background: typeof parsed.background === "string" ? parsed.background : "",
      };
    }
  } catch {
    // 本地存储损坏时回退默认外观。
  }
  return { accent: DEFAULT_ACCENT, background: "" };
}

export function applyAppearance(appearance: Appearance) {
  const root = document.documentElement;
  const [r, g, b] = hexToRgb(appearance.accent);
  const scale = deriveAccentScale(appearance.accent);
  root.style.setProperty("--accent-base", appearance.accent);
  root.style.setProperty("--accent", scale.accent);
  root.style.setProperty("--accent-hover", scale.hover);
  root.style.setProperty("--accent-soft", `rgba(${r}, ${g}, ${b}, 0.12)`);
  // CSS 里所有强调色透明度都写 rgba(var(--accent-rgb), X)，换色时必须同步这三个派生值，
  // 否则页面里的选中态、描边、焦点环与投影会停留在旧主题色。
  root.style.setProperty("--accent-rgb", `${r}, ${g}, ${b}`);
  root.style.setProperty("--accent-deep-rgb", scale.deepRgb);
  root.style.setProperty("--accent-on-soft", scale.hover);
  root.style.setProperty(
    "--app-bg",
    appearance.background ? `url("${appearance.background}")` : "none"
  );
}

export function saveAppearance(appearance: Appearance) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appearance));
  } catch {
    // 背景图过大时可能超出 localStorage 配额；界面仍应用当前外观。
  }
  applyAppearance(appearance);
}

/// 背景图压到最长边 1920、JPEG 0.82，避免 localStorage 被原图撑爆。
export function readBackgroundFile(file: File): Promise<string> {
  if (file.size > MAX_BACKGROUND_BYTES) {
    return Promise.reject(new Error("图片不能超过 12 MB"));
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, 1920 / Math.max(image.width, image.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext("2d");
      if (!context) {
        reject(new Error("无法处理图片"));
        return;
      }
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.82));
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("无法读取图片"));
    };
    image.src = url;
  });
}
