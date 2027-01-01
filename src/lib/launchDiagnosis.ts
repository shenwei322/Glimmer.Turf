export type FailureAction =
  | "java"
  | "account"
  | "download"
  | "instance-settings"
  | "logs"
  | "retry";

export interface LaunchDiagnosis {
  category: string;
  summary: string;
  suggestion: string;
  actions: FailureAction[];
}

/// 日志与错误原文保留给用户排障，但启动参数/认证头里的令牌不能进入界面或剪贴板。
export function redactSensitiveText(text: string) {
  return text
    .replace(/(--accessToken(?:=|\s+))[^\s"']+/gi, "$1[已隐藏]")
    .replace(/(--session(?:=|\s+))[^\s"']+/gi, "$1[已隐藏]")
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[已隐藏]")
    .replace(
      /((?:access[_-]?token|refresh[_-]?token|client[_-]?secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
      "$1[已隐藏]"
    )
    .replace(/(\btoken:)[^\s"']+/gi, "$1[已隐藏]");
}

const RULES: Array<{ test: RegExp; diagnosis: LaunchDiagnosis }> = [
  {
    test: /outofmemory|could not reserve enough space|insufficient memory|内存不足|无法分配.*内存|-xmx/i,
    diagnosis: {
      category: "内存不足",
      summary: "Java 进程没有获得足够的内存，无法完成启动。",
      suggestion: "关闭其他占用内存的程序，或在实例设置中调低分配给该实例的内存后重试。",
      actions: ["instance-settings", "retry", "logs"],
    },
  },
  {
    test: /java|jvm|unsupportedclassversion|launchwrapper|classnotfound|noclassdeffound|temurin|jdk|java\.exe/i,
    diagnosis: {
      category: "Java 环境",
      summary: "启动所需的 Java 运行时不可用、版本不匹配，或与实例不兼容。",
      suggestion: "在 Java 运行时中检查自动选择或手动指定的路径，必要时安装实例要求的版本。",
      actions: ["java", "retry", "logs"],
    },
  },
  {
    test: /账户|令牌|token|authlib|authentication|登录失效|yggdrasil|会话失败|account/i,
    diagnosis: {
      category: "账户认证",
      summary: "当前账户的登录状态未能通过启动前验证。",
      suggestion: "前往账户管理重新登录或切换到可用的账户，然后回到首页重试。",
      actions: ["account", "retry", "logs"],
    },
  },
  {
    test: /opengl|glfw|lwjgl|显卡|驱动|pixel format|unsupported.*display|access violation|0xc0000005|natives/i,
    diagnosis: {
      category: "图形与原生库",
      summary: "游戏在初始化图形环境或本机库时失败。",
      suggestion: "更新显卡驱动，确认 Java 架构与系统一致；查看日志末尾的原生错误可进一步定位。",
      actions: ["logs", "retry"],
    },
  },
  {
    test: /timeout|timed out|超时|network|网络|connect|tls|dns|reqwest|http|下载失败|无法连接/i,
    diagnosis: {
      category: "网络连接",
      summary: "启动过程中需要访问的网络资源未能及时获取。",
      suggestion: "检查网络与下载源是否可用，待连接恢复后重试；已下载的文件会被复用。",
      actions: ["download", "retry", "logs"],
    },
  },
  {
    test: /校验|sha1|文件缺失|缺失|missing|no such file|未找到|not found|corrupt|损坏|version.*json|客户端 jar/i,
    diagnosis: {
      category: "游戏文件",
      summary: "实例或依赖文件不完整，启动在准备阶段中止。",
      suggestion: "重试启动让启动器检查并补全缺失文件；若仍失败，可前往下载中心重新安装对应版本。",
      actions: ["download", "retry", "logs"],
    },
  },
  {
    test: /mixin|mod|forge.*crash|fml|fatal|exception|崩溃|crash/i,
    diagnosis: {
      category: "模组或游戏崩溃",
      summary: "启动后游戏进程异常结束，日志中出现了异常或崩溃线索。",
      suggestion: "查看日志末尾的异常与崩溃分析，尝试禁用最近安装的 Mod 或调整实例配置后重试。",
      actions: ["logs", "retry"],
    },
  },
];

export function diagnoseLaunchFailure(message: string, log: string[]): LaunchDiagnosis {
  const haystack = `${message}\n${log.slice(-80).join("\n")}`;
  return (
    RULES.find((rule) => rule.test.test(haystack))?.diagnosis ?? {
      category: "启动失败",
      summary: "启动器未能完成本次启动，原始错误已保留在下方。",
      suggestion: "查看启动日志定位具体原因，确认实例文件、账户与 Java 环境后重试。",
      actions: ["logs", "retry"],
    }
  );
}
