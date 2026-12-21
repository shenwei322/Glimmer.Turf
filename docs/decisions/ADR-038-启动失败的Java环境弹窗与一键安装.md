# ADR-038 启动失败的 Java 环境弹窗与一键安装

状态：接受

## 背景

启动游戏时如果本机没有可用 Java，或已有 Java 版本低于版本要求、设置里指定的 Java 路径失效，用户只能看到两种弱提示：

- 首页：`preflight` 已把 `java` 项标为 `missing`，但结果只显示成启动条上的一行红字「启动前检查未通过：Java 运行时」；
- 实例管理页：不跑 preflight，直接调用 `start_game`，失败时只弹一条 Toast（例如「检查 Java失败：未找到可用的 Java，请在设置中指定 java.exe 路径」）。

设置页已有 `install_java(feature)` 与安装进度弹窗，但没有和启动失败衔接。并且实测 `install_java` 只使用 Adoptium API 返回的 GitHub 直链，在本机下载速度约 9–14 KB/s，42 MB 的 JRE 17 需要约一小时，一键安装实际不可用；下载后也没有校验。

## 决策

1. **新增后端诊断命令 `launch_environment(version_id)`**（`src-tauri/src/commands.rs`，注册到 `lib.rs`）：
   - 读取与 `start_game` 相同的 Effective 设置（全局 + 该实例的 Java 路径覆盖）和版本 manifest，按 `java::required_major` 得到所需 Java 主版本。
   - 调用与启动相同的 `java::pick` 判断 Java 是否可用；返回 `requiredJava`、`recommendedFeature`、`javaOk`、`javaMessage`（不可用原因）、`javaPath`。
   - `recommendedFeature` 由新增的 `java::recommended_feature(required)` 计算：在 `install_java` 支持的 `[8, 11, 17, 21, 25]` 中取第一个 `>= required` 的值；例如要求 Java 16 推荐安装 17，要求 25 推荐 25，要求高于 25 返回 `None`。
   - 版本 manifest 无法解析时返回 `javaOk = true`：这种失败停在解析阶段，不能误报为 Java 问题。
2. **新增共享弹窗 `LaunchJavaDialog`**（`src/components/LaunchJavaDialog.tsx`）：
   - 标题「Java 运行环境未就绪」；正文说明当前实例、所需 Java 版本、推荐安装的 `Adoptium Temurin JRE {feature}`；原因区显示后端诊断信息。
   - 主按钮「一键安装 Java {feature}」调用已有的 `install_java`，在同弹窗内展示下载/解压进度（复用 `.java-install-progress` 等样式）。安装期间不允许关闭；失败时在弹窗内显示错误并可重试。
   - 安装成功后由前端 `applyInstalledJava` 完成：把全局 `javaPath` 设为新装的 `java.exe`（`save_settings`）；若该实例自己覆盖过旧的 Java 路径，用 `set_instance_settings` 清空 `javaPath`（同时保留实例的 `memoryMb` 与 `javaArgs`）以回落到新的全局默认；随后父页面自动重新尝试启动。
   - `recommendedFeature` 为 `None` 时不显示安装按钮，改为提示手动安装更高版本 Java 并到「设置 → Java 运行时」指定路径。
3. **两处启动入口接入**：
   - 首页 `handleLaunch`：`preflight` 未通过且阻塞项 `id == "java"` 时，调用诊断并弹出安装弹窗；`start_game` 抛错后也先诊断，`javaOk == false` 或错误文本以「检查 Java失败」开头时转为安装弹窗，不再进入原有失败日志弹窗。
   - 实例管理页 `runLaunch`：捕获 `start_game` 错误后调用诊断，Java 问题时弹出同一弹窗；安装完成后用原实例与加载器重新 `runLaunch`。非 Java 错误仍走原来的日志弹窗 / Toast。
4. **`install_java` 增加镜像优先、官方回退与完整性校验**（`commands.rs`）：
   - 从 Adoptium API 响应读取包文件名、大小与 SHA256；候选源顺序为「清华 TUNA 镜像 `mirrors.tuna.tsinghua.edu.cn/Adoptium/{feature}/jre/x64/windows/{filename}`」→「API 返回的 GitHub 官方直链」。镜像文件名只接受纯 ASCII 文件名并必须以 `.zip` 结尾。
   - 单个源连接超时 20 秒（客户端 `connect_timeout` 10 秒）、流式读取 25 秒无新数据判定失败；失败或 HTTP 非 2xx 时清理临时 zip 并尝试下一个源。
   - 下载过程流式计算 SHA256，必须与 API 的 `checksum` 一致才解压；不一致则删掉文件并回退下一个源；全部源失败时返回各源原因。
   - 已存在且可执行的启动器自装 Temurin 直接复用，不重复下载。设置页「安装 Java」也使用同一命令，因此同样获得镜像加速与校验。

## 后果

正面：

- 启动时缺少 Java、Java 版本过低、全局或实例指定的 Java 路径失效都会在首页与实例管理页弹出可操作的修复弹窗，而不是一行红字或 Toast。
- 点击一次即可完成下载、校验、解压、设为默认、清除失效的实例 Java 覆盖并自动重试启动；本机真实验证从「无 Java」到 `Minecraft 1.20.2` 成功运行。
- 镜像优先避免 GitHub 直连过慢；SHA256 保证镜像文件与 Adoptium 官方发布一致，官方直链仍可兜底。
- 非 Java 的启动错误（账户、版本文件、参数等）保持原有错误处理，不会被误导到安装 Java。

负面：

- 安装包约 40–59 MB；安装开始后弹窗不可关闭、命令没有取消能力，网络慢时需要等待（失败后可重试）。
- 只支持 Adoptium Temurin JRE 的 x64 Windows 版本 `8/11/17/21/25`；要求高于 25 时只能给出手动安装指引。镜像未同步最新版本时该源 404 会回退 GitHub，可能重新变慢。
- 一键安装会实际修改全局 `javaPath`，并清空该实例已设置的 Java 路径覆盖（保留内存与 JVM 参数覆盖）；如果实例原本依赖一个特殊 Java 路径，会被新的默认运行时取代。
- 安装成功后的自动重试会真正启动游戏；若启动仍失败于其他环境问题，则回落到原有失败弹窗 / Toast。
- 新增的 `recommended_feature` 单元测试与既有 Rust 测试一样，因本机测试 exe 缺少 comctl32 v6 入口未能运行断言。

## 备选方案

- 只在前端匹配错误字符串决定是否提示：错误文案来自多个分支，容易漏判或误判，也不能可靠得到所需/推荐 Java 版本。
- 只改 `preflight`：实例管理页不调用 preflight，仍会失败；且拿不到结构化的推荐版本。
- 引导用户去设置页手动安装 Java：步骤多，不算「一键」。
- 只从 GitHub 官方直链下载：本机实测约 10 KB/s，42 MB 需要约一小时，无法作为可用的一键安装。

## 验证方式

- `cargo fmt --check`：exit 0；`cargo check --lib --tests`：exit 0。
- `cargo test --lib`：未得出断言结果，测试 exe 仍以 `0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND` 启动失败（环境缺 comctl32 v6 入口），新增的 `recommended_feature` 测试仅编译通过。
- `tsc -b`：exit 0；`oxlint`：0 error / 17 warning（与既有基线一致）；`vite build`：成功。
- 真实窗口（1082×722，本机初始无任何 Java）：
  - 实例管理 → `1.20.2` → 启动：弹出「Java 运行环境未就绪」，「未找到可用的 Java，请在设置中指定 java.exe 路径」，推荐 `Adoptium Temurin JRE 17`，按钮「一键安装 Java 17」。
  - 关闭弹窗回首页 → 启动 `1.20.2`：preflight 同样弹出该弹窗。
  - 点击「一键安装 Java 17」：进度显示「正在从清华镜像下载 jdk-17.0.21.1+2」，数秒内完成下载、校验与解压；弹窗关闭，提示安装完成并自动重试启动；运行页出现 `1.20.2`「运行中」，PID 18184，系统进程窗口标题 `Minecraft 1.20.2`。
  - 核对 `Turf/settings.json`：`javaPath` 为 `C:\Users\24658\AppData\Roaming\com.turf.launcher\java\temurin-17\jdk-17.0.21.1+2-jre\bin\java.exe`；执行该 `java.exe -version` 输出 `Temurin-17.0.21.1+2`；临时 `temurin-17.zip` 已删除；`1.20.2` 无实例级覆盖。
  - 通过运行页「结束」按钮结束游戏，进程退出，运行页恢复空态；回到首页后启动栏显示 `bin\java.exe`。
  - 在实例管理 → `26.4` → 启动（需要 Java 25，本机已有 Java 17）：弹出「指定的 Java 17 低于该版本要求的 Java 25」，推荐 `Adoptium Temurin JRE 25`，按钮「一键安装 Java 25」；本次仅验证弹窗与推荐版本，点击取消，未安装 Java 25。
- 镜像对比：在同一网络下 `curl` 实测 GitHub 直链约 9.8 KB/s，TUNA 镜像约 4.6 MB/s；并逐一 HEAD 确认 8/11/17/21/25 五个功能版本在镜像上的文件名与大小均与 Adoptium API 一致。
- 未验证：镜像 404/超时/校验不匹配时的回退分支（仅代码与编译检查）、实例 Java 覆盖被清空后的自动重试（逻辑已实现但未构造覆盖场景）、Java 25 的实际下载解压、手动安装指引分支（要求高于 25 的版本）。
