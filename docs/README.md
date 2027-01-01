# 文档索引

最后更新：2027-01-01

## 规则

规则不在 `docs/` 维护，入口是仓库根目录：

- [`AGENTS.md`](../AGENTS.md) — AI 代理唯一入口
- [`rules/README.md`](../rules/README.md) — 规则索引与优先级
- [`skills/turf-ui/SKILL.md`](../skills/turf-ui/SKILL.md) — UI 操作手册

## 指南

- [启动器使用与开发](guides/启动器使用与开发.md) — 页面操作、实例管理、环境配置、构建与验证
- [下载版本与安装加载器原理](guides/下载版本与安装加载器原理.md) — 后台任务编排、原版补全、加载器 Meta / installer / processors、前置模组与镜像回退在本项目的落点

## 决策记录

- [ADR-001：治理规则体系（从 Qomicex.Tauri 适配）](decisions/ADR-001-治理规则体系.md) — 建立 `rules/`、`skills/`、`docs/` 三层结构，并裁剪为 turf 实际栈
- [ADR-002：下载与启动接入真实实现](decisions/ADR-002-下载与启动真实实现.md) — Rust 下载引擎、镜像与回退规则、进度事件、Java 扫描与启动参数
- [ADR-026：图标去描边与方角化](decisions/ADR-026-图标去描边与方角化.md) — 补矢量源 `glimmer-icon.svg`，去掉深色描边、端点改径向平切，侧栏与任务栏统一为同一份绿色 G
- [ADR-027：界面正文字体改为 Noto Sans SC 优先](decisions/ADR-027-界面正文字体改为-Noto-Sans-SC-优先.md) — 系统栈调整而非打包字体，中英统一走 Noto，未装则回退雅黑
- [ADR-028：「设置 · 关于」改为分区信息页](decisions/ADR-028-设置关于改为分区信息页.md) — 新增 `AboutPanel` 与 `system_info` 命令，构建哈希由 build.rs 注入，自动检查更新做成真开关
- [ADR-029：全局字号上调一档](decisions/ADR-029-全局字号上调一档.md) — 316 处绝对 px 字号按映射表整体 +1px，`body` 13→14、页面标题 26→28，控件高度不动
- [ADR-030：下载中心密度与资源安装前置检查](decisions/ADR-030-下载中心密度与资源前置检查.md) — 版本行 92→64px、完成任务折叠、去重复按钮与计数、文件夹选择内联；新增 `disk_space` 命令与四项前置检查（兼容性/依赖/同名/空间）
- [ADR-031：下载入口收敛为「安装到实例」](decisions/ADR-031-下载入口收敛为安装到实例.md) — 资源详情的「下载到文件夹」降为次要文字入口「仅下载文件」，卡片安装按钮语义与图标统一
- [ADR-032：账户管理对齐 Qomicex 列表与详情](decisions/ADR-032-账户管理对齐Qomicex列表与详情.md) — 列表加筛选/搜索/星标，点行进入二级路由详情；引入 skinview3d 做 3D 皮肤，离线账户用内置默认皮肤；皮肤上传与披风明确未接入
- [ADR-033：Forge/NeoForge 改为自行解包 installer 并执行后处理步骤](decisions/ADR-033-ForgeNeoForge改为自行解包installer并执行后处理步骤.md) — 不再运行 installer 进程，由启动器解包、落盘、下载两组库、执行 processors 并按 `PATCHED_SHA` 校验主 jar；补全校验去掉 4MB 体积阈值；已用 Forge 1.20.1-47.4.0 真实 installer 验证，未实际启动游戏
- [ADR-035：外观 token 收敛与主题色全站生效](decisions/ADR-035-外观token收敛与主题色全站生效.md) — `:root` 补强调色/墨色三元组、毛玻璃四档、圆角五档；替换 64 处硬编码绿色与 79 处墨色，换主题色后全站跟随；补统一 `:focus-visible` 焦点环
- [ADR-036：实例管理对标热门启动器增强](decisions/ADR-036-实例管理对标热门启动器增强.md) — 卡片/列表补游戏版本与运行中状态、排序文字反馈与空态引导；新增 `rename_instance` / `duplicate_instance` / `export_instance` 命令与 `dialog:allow-save` 权限，提供重命名、复制与 zip 导出
- [ADR-037：实例资源按版本兼容性自动隐藏](decisions/ADR-037-实例资源按版本兼容性自动隐藏.md) — 解析 Fabric/Quilt/Forge/NeoForge 的 Minecraft 版本约束并支持 Maven 区间与 SemVer 谓词；资源页只显示受支持资源，计数/搜索/空态/概览同步，隐藏数量以提示呈现，不删除磁盘文件
- [ADR-038：启动失败的 Java 环境弹窗与一键安装](decisions/ADR-038-启动失败的Java环境弹窗与一键安装.md) — 新增 `launch_environment` 诊断命令与共享 `LaunchJavaDialog`；首页/实例页在 Java 缺失、版本过低或路径失效时弹窗并一键安装推荐 Temurin JRE，安装后设为默认、清实例 Java 覆盖并自动重试启动；`install_java` 增加 TUNA 镜像优先、GitHub 回退与 SHA256 校验
- [ADR-039：运行游戏进程管理页与实时指标](decisions/ADR-039-运行游戏进程管理页与实时指标.md) — 新增 `game_process_stats` 读取工作集/峰值/CPU/句柄；运行页重做为总览条 + 每进程卡片（实例真实图标、运行时长、内存与 CPU 趋势图、日志/目录/结束确认），按 pid 独立采样；修复运行页日志直达与运行中默认读取 `turf-launcher.log`
- [ADR-040：全局布局与操作一致性优化](decisions/ADR-040-全局布局与操作一致性优化.md) — 侧栏再次点击当前项回到该页根视图（强制重挂载 + hash 归位）；全局回到顶部替代下载页专属按钮；统一各页副标题与操作图标并收紧页头间距；侧栏折叠与首页所选实例持久化；账户无匹配清除筛选、首页无实例前往下载中心
- [ADR-041：全局交互控件与键盘操作优化](decisions/ADR-041-全局交互控件与键盘操作优化.md) — 统一 `SearchField`（清除按钮、Esc 清空、`/` 聚焦）；`Select` 方向键/Home/End/Enter/空格/Esc/首字母定位与 ARIA；`Segmented` 方向键与 `aria-pressed`；Modal 优先聚焦输入/主操作、Esc 分层；账户表单 Enter 提交；`Alt+1…5` 全局页面快捷键
- [ADR-042：侧边栏游戏进程图标显示](decisions/ADR-042-侧边栏游戏进程图标显示.md) — 侧栏运行中入口改用首个运行实例的真实图标（加载器兜底），单进程显示状态点、多进程显示数量角标，展开与收起共用同一图标底座
- [ADR-043：统一全局外观](decisions/ADR-043-统一全局外观.md) — 画布叠加主题色柔光；运行页与首页主卡片统一复用 `.card`；按钮 / 输入框 / 下拉共用 `--control-*` 控制层；强调浅底跟随主题色；设置与下载侧轨对齐
- [ADR-044：全功能可靠性优化](decisions/ADR-044-全功能可靠性优化.md) — 设置排队保存 / 失败回滚 / 完整恢复默认；账户改名 UUID 与全局同步；实例运行态与继承保护、重命名回滚；搜索失败重试与多版本筛选；文件下载真实 taskId 与可恢复；第三方账户启动、实例日志路径与 Effective 预检修复
- [ADR-045：下载运行代际隔离与账户并发合并](decisions/ADR-045-下载运行代际隔离与账户并发合并.md) — 恢复时退休旧运行并等待退出后派生独立新句柄；取消占位到清理完成再移出任务表；安装 / 修复 / 文件任务共用运行守卫；账户网络阶段脱离账户锁，结果按目标 id 合并进最新账户表，同步账户命令直接操作加锁存储
- [ADR-046：恢复主线可构建与最小持续集成](decisions/ADR-046-恢复主线可构建与最小持续集成.md) — 将迁移验证副本的完整实现同步回主线；统一所有 Windows 目标的清单嵌入，修正纯领域架构测试，新增 windows-latest CI，并同步过时规则
- [ADR-047：启动可靠性、遥测门控与账户凭据加固](decisions/ADR-047-启动可靠性、遥测门控与账户凭据加固.md) — 自动内存统一由后端解析；进程监视线程记录退出码、广播异常退出并自动分析日志；遥测默认关闭且前后端门控；账户令牌 DPAPI 加密、旧明文迁移、refresh token 轮换即时落盘
- [ADR-048：P2 阶段启动健壮性加固](decisions/ADR-048-P2阶段启动健壮性加固.md) — Java 短缓存与主动失效；引号感知 JVM 参数、GC 模板、官方 default-user-jvm 与日志配置；预检哈希/natives/账户就绪；日志轮转与有界尾部；旧隔离兼容；进程树终止并同步 Flint Core
- [ADR-049：P3 阶段后端取消与进程树优雅收尾](decisions/ADR-049-P3阶段后端取消与进程树优雅收尾.md) — 补全取消调用后端 cancel；Windows 游戏进程加入独立 Job Object，先 WM_CLOSE 等待 2 秒再 TerminateJobObject/taskkill/直接终止回退，并同步 Flint Core
- [ADR-050：P4 阶段发布前缺陷收口与实机验收](decisions/ADR-050-P4阶段发布前缺陷收口与实机验收.md) — 大文件分段跨度块对齐与防停滞；账户局部解密失败/损坏备份/原子写；启动中占位防并发；CurseForge SHA1 与长度校验；整合包取消优先；options.txt 与外部链接防护；installer SHA1；前端零警告与按需拆包；真实 Minecraft 26.3 启动/优雅停止/失败路径验收
- [ADR-051：统一版本下载与加载器安装流水线](decisions/ADR-051-统一版本下载与加载器安装流水线.md) — 加载器安装登记为后台下载任务，缺少原版时同任务补全；Fabric/Quilt 自动安装前置，加载器 Meta、安装器与库支持镜像兜底，Forge/NeoForge processors 补依赖下载与实际输出校验
- [ADR-052：Rust 内核生态补齐与正确性加固](decisions/ADR-052-Rust内核生态补齐与正确性加固.md) — 修正离线 UUID 为 MD5 规则；新增 options.txt/servers.dat 读写与 LAN 发现；OptiFine/LiteLoader 安装器、识别与下载中心入口；补现代 OptiFine 内嵌 launchwrapper-of、加载器实例 natives 与旧版 LaunchWrapper 的 Java 8 启动前检查；不引入 .NET 双运行时
- [ADR-053：移植 Qomicex 下载流程与下载中心布局](decisions/ADR-053-Qomicex下载流程与下载中心布局.md) — 持久任务库与分组/折叠/步骤/速度曲线/重试操作；默认任务中心页；两步式下载新版本与配置安装页；愚人节版本判定修正；保留既有后端下载与资源安装行为
- [ADR-054：下载中心单页聚合](decisions/ADR-054-下载中心单页聚合.md) — 已由 ADR-055 取代
- [ADR-055：下载中心独立子页](decisions/ADR-055-下载中心独立子页.md) — 任务、原版游戏与各资源分类通过二级 hash 切换
- [ADR-056：微软登录应用配置与设备授权](decisions/ADR-056-微软登录应用配置与设备授权.md) — 使用自有公开应用 ID，桌面端管理设备授权、取消与游戏令牌刷新

## 结构与约定

```text
docs/
  README.md              本索引
  decisions/
    ADR-NNN-<slug>.md    架构与规则决策，编号三位，不复用
```

- 新增文档先在本文件登记，再建文件；不建空目录。
- ADR 必备章节：背景、决策、后果（含负面影响）、备选方案、验证方式；状态写在标题下一行。
- 文档与代码同批更新；不描述未实现的能力。
- 引用代码用路径，不整段复制。
- 本索引只登记仓库中实际存在的文档；缺失编号不复用。

## 待办

- [ ] 统一 `index.html` 的 `color-scheme: dark` 与 `index.css` 的 `light`
- [ ] 决定 `tauri.conf.json` 的 `beforeDevCommand` 是否改为 `npm run dev`，避免手动双终端
- [ ] 为 CI 增加真实桌面窗口或游戏启动的受控验收任务，并明确其运行环境前置条件
