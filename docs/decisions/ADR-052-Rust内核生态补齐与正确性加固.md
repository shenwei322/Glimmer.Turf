# ADR-052：Rust 内核生态补齐与正确性加固

状态：接受

日期：2026-12-22

## 背景

Turf Launcher 采用 Tauri 外壳 + Rust 后端 + React 前端，启动、下载、安装器、账户与日志能力都在 Rust 内实现；C# Flint.Core 是另一个技术栈的生态参考，不应为补齐功能引入 .NET 双运行时。对比后确认 Rust 内核有三类缺口：

1. 正确性：离线 UUID 使用 SHA-1，与 Java `UUID.nameUUIDFromBytes` 的 MD5 规则不符；OptiFine/LiteLoader 没有安装器。
2. 生态覆盖：缺少游戏 `options.txt` / `servers.dat` 读写与 LAN 世界发现；加载器识别不覆盖 OptiFine/LiteLoader。
3. 并发卫生：工作区已有未提交的 ADR-051 统一安装流水线（独立任务完成），本轮必须在其上增量修改。

## 决策

1. **正确离线 UUID**：`account::offline_uuid` 改用 `md-5` crate（Cargo.lock 锁定 `md-5 0.10.6`），规则为 `MD5("OfflinePlayer:" + username)` 后设置 version 3 / RFC 4122 variant，输出标准小写连字符 UUID。测试使用标准向量 `Player → a01e3843-e521-3998-958a-f459800e4d11`；离线记录构造、重命名与启动都复用同一函数。SHA-1 依赖继续用于下载/安装器完整性，不删除。
2. **游戏配置模块**：新增 `src-tauri/src/game_settings.rs`（仅 std + 已有 serde，不新增依赖）：
   - `options.txt`：同时接受 `key:value` 与旧 `key=value`，写出一律冒号；值保留冒号/等号/首尾空格；未知键、注释、空行、无法解析行按原顺序保留；重复键 `get/entries` 取最后一行，`set` 折叠被修改键的全部旧行；非法键（空、首尾空白、`#` 开头、含 `: =` 换行）或含换行/NUL 的值被拒绝且不改文件。路径级 `load/get/set` 在文件缺失时返回空配置且不创建，写入走同目录唯一临时文件 + `sync_all` 后替换（Windows 使用 `MoveFileExW(REPLACE_EXISTING|WRITE_THROUGH)`，Unix 使用持久化 rename）。
   - `servers.dat`：模块内手写 RFC 1952 gzip 与 RFC 1951 DEFLATE（stored / fixed Huffman / dynamic Huffman），NBT 编解码支持全部 12 种标签与 Java Modified UTF-8（含 emoji 代理对、NUL）；根 compound 除 `servers` 外所有字段与顺序、根名、每条 server 未知字段无损保留，`servers` 写回原位置。`ServersFile` 按地址忽略 ASCII 大小写原位更新首条、否则追加；`remove` 删除全部匹配；`icon=None`/空移除 icon，`hidden=None` 保留原值；缺失文件返回空且不创建；写入 gzip 压缩并原子替换。根或服务器标签类型非法、截断、负数长度、尾随字节、混合类型列表、超深嵌套都会被拒绝。
   - LAN 发现：Rust 读取 `224.0.0.0:4445` UDP 组播（Windows 用 Winsock 设置字节复用后绑定，加入 224.0.0.0 与 224.0.2.60 组播组，加入失败不致命），在超时内解析 `[MOTD]...[/MOTD][AD]port[/AD]`，按 `(address,port,motd)` 去重并允许达到上限提前返回；缺 `[MOTD]` 使用 `missing no`，端口非法/为空/为 0 或源地址为空时忽略；IPv6 源地址显示自动加方括号。模块暴露 `listen_lan_servers` 供随机端口回环测试与 `discover_lan_servers` 供阻塞调用；未实现 SRV 查询。
3. **Tauri 命令与前端**：`commands.rs` 新增 `read_game_options`、`get_game_option`、`set_game_option`、`list_game_servers`、`add_game_server`、`remove_game_server`、`discover_lan_worlds` 并在 `lib.rs` 注册；版本可选，缺省作用于全局游戏根，指定实例时校验实例名并复用 `instance::game_root`（兼容显式 `isolated:false` 的旧实例）。`download.ts` 增加对应包装类型；实例管理页新增「游戏配置」子页（侧栏「其他」分组：游戏配置 / 日志），可搜索/修改/新增 `options.txt` 键、添加/移除 `servers.dat` 条目、扫描并列出局域网世界；写入期间禁用按钮并用 toast 报告成功/错误。
4. **OptiFine 安装器**：`loader/optifine.rs` 从 BMCLAPI 读取 `{type,patch,filename}` 并按补丁号排序，版本键 `<type>-<patch>`；安装下载安装包（BMCLAPI 优先，`optifine.net/download?f=<filename>` 回退）与通用 launchwrapper 1.12（libraries.minecraft.net 优先，Sponge 仓库回退），调用 `java -cp <installer> optifine.Patcher <vanillaJar> <installer> <tempPatched>`，校验产物为 ZIP 后放到 `libraries/optifine/OptiFine/<mc>_<type>_<patch>/`。**真实启动验收发现**：1.20.1 的 OptiFine 若仍引用通用 `net.minecraft:launchwrapper:1.12`，在 Java 17 上 `Launch.<init>` 抛 `AppClassLoader cannot be cast to URLClassLoader`；安装器现读取 Patcher 产物中的 `launchwrapper-of.txt` 与内嵌 `launchwrapper-of-<ver>.jar`（实测 2.3），校验版本号仅数字/点及 ZIP 头，解到 `libraries/optifine/launchwrapper-of/<ver>/`，现代实例 JSON 改用 `optifine:launchwrapper-of:<ver>`；旧版（如 1.12.2）无内嵌包装器继续用 launchwrapper 1.12 且需要 Java 8。版本 JSON 在现代表用 `arguments.game`、旧版用 `minecraftArguments` 追加 tweakClass，`mainClass=net.minecraft.launchwrapper.Launch`，复制客户端 JAR；失败仅清理本次新建实例目录与临时目录。
5. **LiteLoader 安装器**：`loader/liteloader.rs` 兼容 BMCLAPI 列表的单对象与数组响应，统一取 `build.version` 并去重；版本键为 `1.12.2-SNAPSHOT` 形式。安装下载核心 JAR（`/liteloader/download/?version=...`，按元数据 MD5 校验）与 `build.libraries`（缺 URL 使用 Sponge Maven），写出 `inheritsFrom` 版本 JSON（`build.tweakClass` 缺省 `com.mumfrey.liteloader.launch.LiteLoaderTweaker`，`mainClass=net.minecraft.launchwrapper.Launch`）。任务进度/暂停/取消与统一安装流水线共用，失败仅清理本次新建实例目录。实测 1.12.2-SNAPSHOT 依赖通用 launchwrapper 1.12，必须 Java 8。
6. **识别与界面**：`download::loader_of` 优先识别 OptiFine、LiteLoader（之后才是 NeoForge/Fabric/Quilt/Forge）；`toLoader` 与 `Loader` 类型扩展为 `"OptiFine" | "LiteLoader"`；下载中心加载器列表加入二者；`default_instance_id` 增加 `1.12.2-OptiFine_HD_U_C5` 与 `1.12.2-LiteLoader-1.12.2-SNAPSHOT` 约定；实例图标回落金砧。
7. **启动期准备与兼容性提示（真实启动验收发现）**：
   - **加载器实例缺少 natives**：安装器只在父版本 `versions/<mc>/natives` 解压本地库，加载器子实例没有该目录；1.12.2 的 OptiFine/LiteLoader 实机启动会因 `UnsatisfiedLinkError: no lwjgl64` 秒退。`download.rs` 抽共用 `native_jar_of` 并新增 `native_jars_of`（按 `rules` 与当前平台从合并清单选取）；`launch.rs` 新增 `ensure_instance_natives`，在参数阶段前按 `missing_native_files` 判断并解压到 `versions/<id>/natives`。实际启动测试前删除实例的 `natives`/`logs`，由内核自动重建 11 个本地库并成功进入游戏。
   - **旧版 LaunchWrapper 需要 Java 8**：`launch::requires_java8_wrapper` 识别 `mainClass=net.minecraft.launchwrapper.Launch` 且引用 `net.minecraft:launchwrapper:`/`launchwrapper-*.jar`、不含 `optifine:launchwrapper-of:` 的实例；`pick_java` 在选中 Java 主版本 > 8 时返回错误，提示安装/指定 Java 8。`launch_environment` 复用同一判断，把 `javaOk=false`、`recommendedFeature=8` 与原因交给既有的「Java 运行环境未就绪」弹窗；`start_game` 在 `java` 阶段即失败，不会启动游戏进程。
   - `launch::launch_with_emitter` 抽象事件出口（生产实现仍由 `tauri::AppHandle` 发 `game://stage`/`game://log`/`game://exited`），使集成测试可直接收集事件并验证真实进程启动、存活、优雅停止；`launch::launch` 对外签名不变。
8. **文档**：更新 `README.md`、加载器安装指南，并新增本 ADR。保留工作区已有的 ADR-051 内容与改动，不覆盖他人的下载流水线实现。

## 后果

正面：

- 离线 UUID 与 Java `OfflinePlayer` 服务端一致，旧错误实现产生的身份在首次重命名/新登录后可被纠正。
- 实例页可以直接管理官方 `options.txt`、`servers.dat` 与局域网世界，不再需要外部编辑器；文件写入原子、未知字段保留，能够安全处理真实 NBT 与中文/emoji。
- 下载中心新增 OptiFine 与现代/旧版 Minecraft 的 OptiFine 安装，以及 1.7.10–1.12.2 等旧版 LiteLoader 安装；二者使用独立实例目录与 `inheritsFrom`，不摊平父版本。
- 依旧只有 Rust + Tauri 一套运行时，没有新增运行时依赖或 .NET 打包成本。

负面影响与残余风险：

- OptiFine Patcher 与 LiteLoader 下载都依赖外部网络/镜像：BMCLAPI 的 LiteLoader 重定向目标偶发 403/500（本次测试首次两次失败、统一使用生产 User-Agent 后通过）；镜像不可达时安装失败并保留可重试状态。
- OptiFine 安装要求第一个可用 Java 为 `java::pick` 选出的最低满足版本；Patcher 无超时/进程树托管，异常时可能留临时进程。内嵌 `launchwrapper-of` 仅按 1.20.1 实测的 2.3 布局实现；其它现代版本若结构不同会安全失败或回退旧包装器（需要 Java 8）。
- 旧版 LaunchWrapper 实例在没有 Java 8 的机器上不能直接启动，只提示并推荐安装 Temurin JRE 8；本机真实启动使用临时下载的 Temurin 8（`jdk8u514-b01-jre`，SHA256 与 Adoptium API 返回值一致），没有验证 UI 弹窗一键安装 Java 8 的完整交互。OptiFine 1.20.1 使用 Java 17 启动。
- LiteLoader 仅实现旧版 `minecraftArguments` 路径为主（现代 profile 也会追加 `arguments.game`），不处理第三方分支；不提供 Cleanroom；不查 SRV 记录。
- 账户认证仍只支持 Microsoft 设备码 + 第三方 Yggdrasil（含 LittleSkin/统一通行证密码登录）；未增加 C# 参考中的 LittleSkin OAuth 独立流程或自动刷新第三方令牌。
- 游戏配置界面未在真实桌面窗口逐项手测；构建与 lint 通过，LAN 仅验证模块级 UDP 回环与固定端口组播用例。`start_game`/`launch_environment` 的 Tauri 命令接线只做编译、单元与独立内核真实启动验证，未在 Tauri 运行时点击启动按钮验证 Java 8 弹窗。

## 备选方案

- 直接把 C# Flint.Core 引入 Tauri：需要 .NET 10 运行时/自包含发布、sidecar 或 P/Invoke 桥，且与现有 Rust 实现大面积重复并引入 GPLv3 衍生义务，不采用。
- 为 `options.txt` / NBT 新增 crate：现有 Cargo.lock 与网络环境已经能离线编译，模块内实现避免新增依赖与许可证审查；实现聚焦 Minecraft 需要的子集并带真实 gzip 互操作测试。
- 只用 `reqwest` + 外部 `gzip` 命令解压/压缩 servers.dat：依赖系统工具且跨平台不稳定，不采用。

## 验证方式

2026-12-22 实际执行（工作目录 `src-tauri`，Rust 1.99.0，离线和锁定依赖）：

- `cargo fmt --check`、`cargo check --lib --tests --locked --offline`：退出码 0，无 warning/error。
- `cargo test --lib --locked --offline`：**241 passed、0 failed、23 ignored**。新增默认测试覆盖：离线 UUID 标准向量；game_settings 的 options 解析/保存/旧格式兼容、NBT 全标签与异常输入、真实 gzip stored/fixed/dynamic 解压、servers.dat 真实样例及增改删/保存重载、LAN 回环监听与解析；OptiFine 版本/JSON/库路径、内嵌 launchwrapper-of 的 JSON 选择/版本校验/解包；LiteLoader 响应/JSON/库路径；`loader_of` 识别 OptiFine/LiteLoader；`native_jars_of` 平台与 rules 选择；旧版 LaunchWrapper 识别与 Java 8 错误。ignored 新增 `real_installed_loader_launches_and_stops`，其余 22 个为既有联网/真实游戏测试。
- `cargo test --test architecture --locked --offline`：1 passed。
- `cargo test --lib --locked --offline game_settings -- --ignored`：固定 4445 的 `discover_lan_servers_end_to_end_on_fixed_port` 1 passed。
- `cargo clippy --lib --tests --locked --offline`：退出码 0；新模块 `game_settings` / `optifine` / `liteloader` 无 warning，总计 29 条为 commands/download/launch 的既有警告（参数数量、`drop(state)`、既有 `result_large_err`/`too_many_arguments` 等）。
- 前端 `npm run lint`：0 warnings、0 errors；`npm run build`：通过。
- 真实安装（临时目录 `%TEMP%/turf-optifine-test-game`，从测试夹具复制，不触碰用户游戏目录）：
  - `install_optifine_into_temp_dir`：首轮 12.72 秒通过；加入内嵌包装器提取后重装 341.05 秒通过（网络较慢），覆盖 1.12.2 `HD_U-C5` 与 1.20.1 `HD_U-I6`。1.20.1 版本 JSON 现为 `optifine:OptiFine:1.20.1_HD_U_I6` + `optifine:launchwrapper-of:2.3`（path `optifine/launchwrapper-of/2.3/launchwrapper-of-2.3.jar`），实际文件 15930 字节；1.12.2 仍为 `net.minecraft:launchwrapper:1.12`。
  - `install_liteloader_into_temp_dir`：重装 1.46 秒通过，版本 `1.12.2-LiteLoader-1.12.2-SNAPSHOT`，核心 JAR 与 Sponge 依赖落盘、MD5 校验通过，启动参数含 `--tweakClass com.mumfrey.liteloader.launch.LiteLoaderTweaker`。
- **真实进程启动与优雅停止**：从临时真实游戏目录删除三个加载器实例的 `natives` 与 `logs` 后，用 `cargo test --lib --locked --offline real_installed_loader_launches_and_stops -- --ignored --nocapture` 逐个运行（`TURF_TEST_GAME_DIR` 指向临时夹具；结果中的 `exit=Some(1)` 是旧版游戏收到 WM_CLOSE 的退出码，`stopped=true` 表示走的是主动停止路径）：
  - `1.20.1-OptiFine_HD_U_I6`（默认扫描选择 Java 17）：修复前日志在 `net.minecraft.launchwrapper.Launch.<init>` 抛 `ClassCastException: AppClassLoader cannot be cast to URLClassLoader`；改用 `launchwrapper-of:2.3` 并重装后测试通过，`alive_after_18s=true exit=Some(0) stopped=true tail_lines=300 stages=5 logs=876`，日志含 `[OptiFine] *** Reloading custom textures ***`、`Stopping!`。
  - `1.12.2-OptiFine_HD_U_C5`（`TURF_TEST_REAL_LAUNCH_JAVA` 指向临时 Temurin 8 `jdk8u514-b01-jre`）：测试通过，`alive_after_18s=true exit=Some(1) stopped=true tail_lines=300 stages=5 logs=538`；内核自动重建 `natives/` 11 个文件，日志含 `[OptiFine] *** Reloading custom textures ***`。
  - `1.12.2-LiteLoader-1.12.2-SNAPSHOT`：先用默认 Java 17 运行，内核在启动前返回 `检查 Java失败：该实例使用旧版 LaunchWrapper，只能使用 Java 8 启动；当前选中的是 Java 17（…）`，未创建进程/未生成 `natives`；改用上述 Java 8 后测试通过，`alive_after_18s=true exit=Some(1) stopped=true tail_lines=300 stages=5 logs=653`，自动解出 `natives/` 11 个文件，日志含 `Bootstrapping LiteLoader 1.12.2`、`Sound engine started`。
- `installed_loader_arguments_build -- --ignored`：真实夹具上 OptiFine 1.12.2 / 1.20.1、LiteLoader 1.12.2 与既有 Forge/NeoForge/Fabric/Quilt/LegacyFabric/Babric 参数均通过，OptiFine/LiteLoader 的 `--tweakClass` 与 classpath 断言通过。
- 外部互操作：模型生成的 gzip 经 Python 3.14 `gzip.decompress` 逐字节校验，Python 生成的 stored/fixed/dynamic 三种块样例由 Rust 单测解压并往返。

未验证：真实桌面窗口里的游戏配置/局域网 UI 操作与 Tauri 运行时点击启动（真实启动通过 `launch_with_emitter` 独立内核测试完成，未做窗口截图/鼠标操作）；通过 UI 的「Java 运行环境未就绪」弹窗一键安装 Java 8 并重试的完整交互（只验证了共享 `pick_java` 的拒绝/放行单元测试与内核拒绝日志）；第三方真实账户登录；非 Windows 上 UDP 组播与 `java` 子进程表现。
