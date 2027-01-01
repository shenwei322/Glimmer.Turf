# Turf Launcher（Glimmer）

Minecraft 桌面启动器，带真实下载、加载器安装、账户、实例与进程管理能力。白色主题、无边框窗口、侧边栏可折叠，关键动效由 GSAP 驱动。

## 技术栈

- React 19 + TypeScript
- Vite 8
- Tauri 2（无边框窗口、DWM 圆角、自定义窗口按钮）
- Rust 下载引擎（reqwest + tokio，镜像、SHA1、断点续传、并发队列）
- Rust 启动器（Java 扫描、启动参数拼装、进程管理）
- GSAP（侧栏折叠、页面转场、下拉展开、启动进度）
- lucide-react（统一线性图标）
- 无 UI 组件库，样式为手写 CSS

## 运行

```bash
npm install

# 只调前端，浏览器打开
npm run dev

# 桌面窗口（无边框）：另开终端保持 npm run dev 运行
npm run tauri -- dev

npm run build            # 前端产物
npm run tauri -- build   # 桌面安装包
```

## 验证与 CI

```bash
npm ci
npm run lint
npm run build

cd src-tauri
cargo fmt --check
cargo check --lib --tests --locked
cargo test --lib --locked
cargo test --test architecture --locked
```

- CI 定义在 `.github/workflows/ci.yml`，在 `windows-latest` 上执行同一组前端与 Rust 检查。
- 单元测试中的网络与真实游戏目录用例标记为 `#[ignore]`，需要时用 `cargo test --lib <name> -- --ignored` 手动运行。
- CI 不启动真实窗口或游戏；当前仓库尚未保留自动实机验收脚本。2026-12-21 已用独立 Flint Core 探测程序（`%TEMP%` 临时程序，不入库）对真实 Minecraft 26.3 + Temurin 25 完成一次手动验收：通过 `Launcher::launch` 启动并运行 10 秒，真实输出 LWJGL 3.4.3、OpenAL 与区块纹理图集日志，随后 `stop` 经 `WM_CLOSE` 优雅退出，退出码 0、`stopped=true`，耗时约 0.6 秒；用无效 `-XX:+ThisOptionDefinitelyDoesNotExist` 触发真实 JVM 秒退，启动命令返回退出码 1。桌面窗口交互、真实账户与真实下载任务仍非自动验收范围。

## 窗口

- `decorations: false`，没有系统标题栏
- 右上角只有三个自绘按钮：最小化、最大化/还原、关闭
- 顶部 40px 为拖拽区域
- Windows 窗口边缘和阴影交由系统绘制，Windows 11 保留圆角。阴影外观受系统视觉效果和窗口状态影响。

## 页面

| 路由 | 说明 |
| --- | --- |
| `#home` | 启动游戏：本地已安装版本列表 + 真实启动（Java 自动匹配；缺少 Java 或版本不足时弹窗说明原因并可一键安装 Temurin JRE）；可从首页直接查看当前实例日志，记住上次选择的实例，没有任何实例时主按钮改为「前往下载中心」 |
| `#running` | 运行游戏页面以紧凑列表显示实例图标、名称、运行状态、加载器和 PID。每行右侧可查看日志、打开目录或确认结束进程，下方显示运行时长、内存与峰值、CPU 占用、句柄数和趋势图。每 2 秒采样一次，也可手动刷新。多个游戏同时运行时，列表上方显示进程数、合计内存、合计 CPU 与最长运行时间。没有运行中的游戏时可返回首页启动。 |
| `#download` | 下载中心：左侧导航切换独立子页，默认显示下载任务。原版游戏为 `#download/game`，社区资源按分类使用 `#download/mod`、`#download/modpack`、`#download/datapack`、`#download/resourcepack`、`#download/shader`。下载任务页展示状态筛选（全部 / 下载中 / 已暂停 / 已完成 / 失败）与按资源类型分组折叠，任务卡展示图标、状态徽章、版本 / 加载器 / 时间、步骤或速度曲线、文件与字节进度、错误信息，支持暂停 / 继续 / 取消 / 重试 / 移除 / 清除已结束的任务；原版游戏页采用两步式「下载新版本 → 配置安装」（分类标签、搜索、五种排序、网格 / 列表切换、远程与筛选计数），配置实例名、加载器与版本后开始下载并切换到下载任务页；社区资源页支持 Mod / 整合包 / 数据包 / 资源包 / 光影包切换、筛选、收藏与资源详情安装；资源详情按游戏版本筛选时匹配文件支持的全部版本；搜索加载失败保留已加载列表或展示可原地重试同一页的错误态 |
| `#versions` | 实例管理：真实扫描本地版本、游戏目录、实例大小与修改时间；网格/列表双视图显示游戏版本、加载器、运行中状态，可按已安装的加载器筛选，按修改时间或名称排序。点击实例打开详情，右键或 `⋯` 菜单可设为首页实例、打开目录、进入设置、查看日志和复制名称；可重命名实例、复制整份实例（mod/存档/配置）、导出 zip 备份与删除；运行中的实例禁止重命名、复制、导出与删除（前后端双重校验），被继承的父实例禁止删除；重命名失败恢复原身份与继承关系，复制失败清理半成品；子页 `#versions/<tab>` = 概览 / Mod / 资源包 / 光影 / 数据包 / 存档 / 游戏配置 / 日志 / 设置，读取真实文件与日志；「游戏配置」编辑 `options.txt` 键值、`servers.dat` 服务器列表并扫描局域网世界；运行页跳转日志支持带空格、中文或 `%` 的实例名；旧实例的异步扫描结果不会覆盖当前实例；Mod 页自动检测游戏版本与加载器，只显示兼容当前实例的 Mod，不兼容项隐藏并提示数量（不删除文件） |
| `#account` | 账户管理。当前账户置顶，右侧可编辑资料、复制 UUID。点击账户行可查看完整 UUID、预览皮肤或确认删除。单账户时，列表下方提供三种快速添加入口。多账户时可按类型筛选、按游戏名或 UUID 搜索。切换后新账户轻微上移并淡入，开启减少动态效果后直接显示。 |
| `#settings` | 设置：子页 `#settings/<section>` = 启动器设置 / 启动器外观 / Java 运行时 / 日志与诊断 / 关于。搜索框支持按名称、说明或关键词查找。用方向键选择结果，Enter 定位，Esc 退出。连续修改排队落盘并合并，保存失败回滚到最近确认值；恢复默认同时重置后端设置项、主题色与背景图；自定义下载源在没有预设地址时也可选择并填写；滑块支持指针与键盘提交；测试翻译结果在切换接口后清空 |

全局交互约定：

- 「添加账户」弹窗通过文字标签切换登录方式，底部保留取消和确认按钮。微软登录获取验证码后自动复制并打开授权页面，剪贴板不可用时仍可手动复制或在浏览器输入；应用配置错误时可直接前往登录设置。离线账户可查看字符数和 UUID，第三方账户可同时填写用户名和密码。「编辑账户资料」在表单上方显示账户名和类型。
- 账户管理支持微软设备码授权、离线账户和第三方 Yggdrasil 服务。搜索 UUID 时可省略连字符。离线账户只改名时按 OfflinePlayer 重算 UUID，手动修改 UUID 时使用填写的值。微软和第三方账户的 UUID 只读。改名后详情地址随账户 ID 更新，新增、切换、改名、删除后侧栏与首页同步刷新。
- 页头保留标题和常用操作，按需显示数量或状态；长页面滚动超过 320px 时右下角出现全局「回到顶部」按钮（不再由下载页单独维护）。
- 再次点击侧栏当前项会回到该页根视图：实例管理回到列表、下载中心回到任务页、设置回到默认分区、账户管理回到账户列表。
- 侧栏折叠状态（`turf.sidebar.collapsed`）与首页上次选择的实例（`turf.home.lastVersion`，键为 `实例id:Loader`）写入 `localStorage`，重载/重启后恢复；记录失效时自动回落默认值。
- 首页底部启动栏集中显示实例、游戏版本、加载器、Java 环境和内存。点击实例名向上展开列表，点击「下载新版本」直接进入原版游戏页，返回首页时刷新本地实例。下方可打开实例详情、设置、目录和日志。
- 首页「当前账户」菜单会根据可见空间向上或向下展开，账户较多时可在菜单内滚动。按钮聚焦时按 `↓` 从当前账户开始，按 `↑` 从末项开始，按 `Enter` 切换，按 `Esc` 收起并返回按钮。
- 侧栏运行中入口显示首个运行实例的图标（自定义图标不可用或加载失败时按加载器兜底）；展开显示「运行中」与版本信息，收起仅保留图标；单个进程显示状态点，多个进程在图标右下角显示数量角标。
- 空态给出下一步：账户筛选无匹配可一键清除筛选、实例搜索无结果可清除筛选、运行页空态可前往启动。首页和实例管理没有已安装版本时，可直接打开版本选择页。
- 搜索与键盘：搜索框支持右侧清除按钮、聚焦时 `Esc` 清空、非输入状态按 `/` 聚焦当前页搜索框；自定义下拉支持 `↑/↓/Home/End/Enter/空格/Esc`、首字母定位与活动项滚动可见；分段按钮支持方向键/Home/End 切换；弹窗打开时优先聚焦输入框或主操作，确认类默认落在「取消」，`Esc` 关闭后焦点归还触发元素；账户/重命名等表单支持 Enter 提交。
- 全局快捷键：`Alt+1` 启动游戏、`Alt+2` 下载中心、`Alt+3` 实例管理、`Alt+4` 账户管理、`Alt+5` 设置（输入状态、弹窗打开时不抢占）；侧栏悬停提示显示对应组合键。
- 设置保存采用串行队列，错误以错误态 Toast 展示并回退界面；恢复默认是一组原子操作，后端设置保存失败时不会先重置本地主题。
- 运行中的实例只允许查看运行状态、打开目录与调整设置；危险操作在按钮、右键菜单与后端命令三处均被拦截。

## 动效

| 位置 | 效果 |
| --- | --- |
| 侧边栏 | 76 ↔ 188，标签淡出/位移，箭头旋转，图标内边距同步过渡 |
| 页面切换 | 内容淡入 |
| 设置分类 | 切换时内容整体淡入 0.18 秒，导航保持原位 |
| 首页 | 标题上浮、启动条从底部进入 |
| 版本下拉 | 菜单缩放 + 淡入，向上弹出 |
| 开关 | 滑块位移 |
| 启动 | 进度条与阶段文案，失败回落到待机 |
| 下载中心 | 任务进度条以 transform 过渡；速度曲线每 500ms 采样绘制；分组折叠只隐藏不卸载 |

## 前端构建

- Vite 将入口、React、通用 vendor、three 与 skinview 分包；three 与 skinview3d 仅在首次打开账户详情时动态加载，主入口初始 JS 约 610 kB，最大按需 chunk 为 three 的 486 kB，构建无体积与无效动态导入警告。
- 皮肤 3D 预览在异步模块就绪后创建 viewer 与 `ResizeObserver`，卸载时释放 viewer、canvas 与观察器；动态导入失败时预览保持空白，不影响账户其他操作。

## 全局外观

- 六个页面共用页头、边距和卡片间距，保留自定义背景图。下载中心与实例详情的分区导航在窄窗口下横向排列。
- 设置页左侧竖排显示五个分类，滚动右侧内容时分类栏保持可见。启动器设置按基础设置、目录和下载与网络分组。「安装 Java」弹窗按行列出版本和适用范围。「关于」顶部显示版本与项目链接，下方提供更新检查、运行环境、配置目录、贡献者、依赖清单和参考项目。
- 在设置中搜索「贡献者」可定位到贡献者卡片。名单和 GitHub 头像随应用发布，离线可见。头像加载失败时显示账号首字母。点击头像或账号名可打开 GitHub 个人主页，点击「查看全部贡献者」可打开仓库的贡献者列表。
- 在设置中搜索「赞助商」可查看赞助致谢。QQ 用户使用脱敏署名和随应用发布的头像，离线可见。头像加载失败时显示 QQ 字样。
- 首页右上角依次显示当前账户和公告，启动栏保留在底部。公告默认显示最近两条的标题和日期，展开后可在卡片内滚动，点击标题查看全文。
- 按钮、输入框与下拉触发器共用控件底色和描边，聚焦时突出显示主题色。
- 选中行、账户悬停、最新版本、运行中的实例、模组 / 资源图标底与安装弹窗版本提示使用主题强调浅底；主题色变化时控件和卡片高亮同步更新。警告、危险与光影 / 整合包等分类标识色保持固定语义。

## 下载

- 版本清单、版本 JSON、客户端 jar、库文件、资源对象来自 Mojang 与 BMCLAPI，逐文件 SHA1 校验后落盘到游戏目录。顺序下载在已知文件大小时校验最终字节数；大于 8 MiB 的 Range 分段目标向上对齐到 1 MiB 块边界，并在单次请求未推进时失败退出，避免半块结尾导致重复请求同一区间。
- 断点续传：每个文件写 `.part`，中断后续传；已存在且大小匹配的文件直接跳过。
- 暂停保留临时文件与分块位图；继续时先等待旧运行完全退出，再用独立的新运行句柄补齐缺失，旧运行不会在恢复后“复活”或发布过期进度；取消立即从任务列表与进度事件移除，后台等待运行退出后清理本次新建的半成品实例目录，清理完成前拒绝同名新任务；单文件失败重试 3 次，不阻断其余文件。整合包解压 overrides 时逐条目检查取消，取消优先于结果，本次新建的实例目录会被清理。
- 下载源可切换：BMCLAPI（默认）/ 官方 / 自定义（需兼容 BMCLAPI 路径）；切换在「设置 → 下载与网络」。
- 测速：设置页对每个源请求一次版本清单并显示延迟，低于 500 ms 标绿、1500 ms 以上标红，失败显示「不可用」。
- 自动选源（默认开启）：启动时与重新探测后取延迟最低且可用的源，忽略固定选择；手动点击某个源会关闭自动选源。
- 下载任务面板与后端任务表共用真实 taskId，进度通过 `download://progress` 事件同步；文件资源任务暂停后可继续，取消会中止对应任务；社区资源安装与「仅下载文件」共用该机制。
- 任务中心：前端任务库持久化到 `localStorage`（`turf:download-tasks:v1`），记录名称、资源分组、游戏版本、加载器及版本、图标、创建 / 完成时间、失败原因、重试描述符（版本安装、加载器安装、单文件下载）。进度事件全局监听并防抖落盘；页面重新进入或应用重启时读取本地历史并用 `list_downloads` 对账：仍在后端的任务恢复进度，上次未结束但后端已不存在的任务标为「应用已退出，任务已中断」，有重试描述符的卡片可一键重新入队。暂停 / 继续 / 取消直接调用既有后端命令；重试按原描述符重新发起对应安装或文件任务并复用卡片；移除或清理终态任务同时调用后端 `clear_finished_downloads`，避免已删除卡片被再次对账补回。
- 任务卡布局参考 `Qomicex.Tauri-main` 的下载管理中心：有任务时显示状态筛选与任务数。「清除已结束」经确认移除已完成、失败及已取消的记录，保留已下载文件与进行中的任务。分组固定顺序为游戏 → 整合包 → Mod → 资源包 → 光影 → 数据包 → 存档 → Java → 其他，空分组不显示；分组折叠状态独立持久化到 `turf:download-groups-collapsed`，折叠只做视觉隐藏以保留速度图采样历史。卡片步骤由后端实际阶段（准备 / 下载 / 解压 / 安装 / 完成）与整合包消息映射，速度曲线约 20 秒窗口；错误卡展示后端错误原文。
- 版本下载流程参考 Qomicex 的新版本页面：分类为全部 / 正式版 / 快照 / 愚人节版 / 旧版 Beta / 旧版 Alpha，支持搜索、推荐 / 最新 / 最早 / 名称升序 / 名称降序排序与网格 / 列表切换；愚人节版只认已知愚人节 id 或 4 月 1 日的快照，不再把 4 月 1 日发布的正式版误判为愚人节。选择版本进入「配置安装」：实例名自动按版本或「版本-加载器-加载器版本」生成并在重名时追加序号，加载器下拉复用 Fabric / Quilt / Forge / NeoForge / LegacyFabric / Babric / OptiFine / LiteLoader，版本下拉优先推荐稳定版并随选择更新自动实例名；开始下载先登记任务卡再调用既有 `start_download` / `start_install_loader`，成功后跳到任务中心。整合包按清单自动创建实例、资源安装前置依赖与文件下载到指定目录仍由既有后端与资源安装弹窗处理。
- 社区资源的「安装资源」弹窗并排显示目标实例和资源版本。安装前可查看兼容性、磁盘空间、同名文件及模组依赖，底部固定显示下载摘要和操作按钮。存在同名文件时按钮显示「覆盖安装」。整合包按清单自动创建独立实例，弹窗只显示整合包文件大小，不含后续下载的游戏和加载器。
- 社区资源切换分类时重置搜索、筛选、排序和「只看收藏」。筛选面板可按 Esc 收起。无限滚动仅在当前页成功后推进页码；失败时暂停自动加载，并在列表下方给出「重试」按钮重试失败页，不会跳过整页；分页模式失败同样可原地重试。
- 资源类（Mod / 资源包 / 光影 / 整合包）使用 Modrinth 公开 API，落盘到对应子目录。CurseForge 文件接口返回的 SHA1 会传入下载任务；截断或内容替换会由长度与 SHA1 校验拦截。

限制：整合包只下载 `.mrpack`；后端下载队列与断点续传位图仍只保存在内存，进程退出后未完成任务不能继续下载，只能在任务中心看到中断记录并重新发起（已落盘文件会被复用）；前端任务历史保留在本地，清除浏览器/WebView 存储会丢失历史卡片。整合包在线安装由后端按“下载包 → 导入实例”分阶段上报，任务中心会按后端实际任务 id 显示；这类自动发现的任务没有前端重试描述符，失败后需重新发起安装。任务步骤由现有阶段推导而非后端逐步骤 DAG，整合包内细粒度并行步骤不会逐条展示。离线不可用。

## 加载器

- Fabric / Quilt / LegacyFabric / Babric：读取对应 Meta 的 profile JSON，写入 `versions/<id>/<id>.json` 并下载全部依赖库，`inheritsFrom` 指向已安装的原版。Fabric Meta 按下载源偏好在 BMCLAPI 与官方源之间排序并保留另一侧兜底；Quilt Meta 以官方源优先（BMCLAPI 的 `quilt-meta` 路径当前 404，仅保留为兜底）。
- Fabric 自动把 `fabric-api`，Quilt 自动把 `qsl` 从 Modrinth 下载到实例的 `mods/`（官方 API 失败切 MCIM 镜像）；前置模组解析或下载失败会中止安装。
- LegacyFabric / Babric 的 profile 库只有 `name` / `url` 且带 `natives` 映射时（如 `lwjgl-platform`），按当前系统追加 `natives-windows` / `natives-osx` / `natives-linux` classifier 后下载。
- 启动参数与下载产物对齐：classpath 对上述 natives-only 库使用 classifier 文件名；Babric 使用的 `${auth_session}` 占位符按离线 `-`、在线 `token:<access_token>:<uuid>` 展开。
- 下载中心选择加载器后只发起一个后台任务：缺少目标原版时由同一任务先补全原版版本 JSON、客户端 jar、依赖库与资源，再安装加载器；任务共用下载队列的进度、暂停、继续与取消。安装失败或取消时清理本次新建的实例目录。
- 实例名：安装时写入详情页填写的实例名（默认取版本号，重名自动加 `-2`、`-3`），同一原版版本可创建多个不同实例。
- 加载器识别：按 `mainClass` 与 `libraries` 的包名判断，实例名可自由命名而不影响识别。
- Forge / NeoForge：由启动器解包官方 installer、下载依赖并执行 processors，详见 ADR-033 与 ADR-051。installer 候选包含官方 Maven、BMCLAPI Maven 与 NeoForge ForgeCDN，下载后按 Maven 同目录 `.sha1` 校验；NeoForge 1.20.1 使用 `net/neoforged/forge` 坐标。
- Legacy Forge installer（无 processors）不要求 `data/client.lzma`：版本模板回退 `install_profile.versionInfo`，从安装包 `install.filePath` 或 `maven/{MavenToPath(path)}` 提取内置 Forge jar 落盘到 `libraries/`；1.7.10 等双后缀时代在用户传入裸版本号时自动补 `-<mc>` 安装器候选。
- Forge / NeoForge 的 processor 依赖缺失时按 Maven 坐标从配置源与官方仓库补齐；`outputs` 按 install_profile 的占位符对象展开并用声明 SHA1 核对。所需 Java 大版本取原版版本 JSON 的 `javaVersion.majorVersion`。
- OptiFine：`list_loader_versions` 从 BMCLAPI `/optifine/<mc>` 获取 `type`/`patch` 列表并按补丁号排序，版本键为 `<type>-<patch>`（如 `HD_U-C5`、`HD_U-I6`、`HD_U_I5-pre4`）。安装时下载对应安装包并校验为 ZIP/JAR，同时准备通用 1.12 `launchwrapper-1.12.jar`（libraries.minecraft.net，回退 Sponge 仓库），以 `java -cp <installer> optifine.Patcher <vanilla jar> <installer> <patched jar>` 生成 `libraries/optifine/OptiFine/<mc>_<type>_<patch>/OptiFine-<mc>_<type>_<patch>.jar`。补丁产物若内嵌 `launchwrapper-of.txt` / `launchwrapper-of-<ver>.jar`（1.13+ 的现代 OptiFine，实测 1.20.1 为 2.3），先校验版本号只含数字与点，再把包装器解出到 `libraries/optifine/launchwrapper-of/<ver>/`，版本 JSON 的库写为 `optifine:launchwrapper-of:<ver>`；该包装器可在 Java 17 上运行，不再因通用 launchwrapper 1.12 的 `URLClassLoader` 强转而秒退。旧版产物无内嵌包装器时继续用 `net.minecraft:launchwrapper:1.12`。复制实例客户端 JAR 并写入独立 `inheritsFrom` JSON：旧版父清单保留 `minecraftArguments` 并追加 `--tweakClass optifine.OptiFineTweaker`，现代清单在 `arguments.game` 追加同项；`mainClass` 固定为 `net.minecraft.launchwrapper.Launch`。冲突的实例名先清洗，失败仅清理本次新建实例目录。
- LiteLoader：版本列表接受 BMCLAPI 数组与单对象两种响应，统一取 `build.version`（缺省顶层 `version`），支持 `1.7.10`–`1.12.2` 等旧版；安装下载 `com.mumfrey:liteloader:<version>` 核心 JAR（元数据声明 MD5 时校验），其余 `build.libraries` 无 URL 时走 Sponge Maven，并落盘到公共 `libraries/`；写出 `inheritsFrom` 清单，旧版用 `minecraftArguments`、现代用 `arguments.game` 追加 `build.tweakClass`（缺省 `com.mumfrey.liteloader.launch.LiteLoaderTweaker`），`mainClass` 为 launchwrapper。下载统一走任务的进度/暂停/取消，失败仅清理新建实例目录。实测 1.12.2-SNAPSHOT 依赖通用 `launchwrapper:1.12`，只能用 Java 8 启动。
- Cleanroom 及其它未实现的加载器不在下载中心提供；加载器识别覆盖 `OptiFine` 与 `LiteLoader`，实例图标回落到金砧图标。

## 启动

- 版本来源：扫描游戏目录 `versions/*/*.json`，与下载中心共用同一目录设置；游戏目录在实例页概览中显示。
- Java：按 `JAVA_HOME`、`PATH`、常见 JDK 安装目录、官方启动器 `runtime`、启动器自装 Temurin 顺序扫描，读取 `javaVersion.majorVersion` 选满足要求的最低版本；也可在设置中手动指定。自动选择使用 30 秒短缓存，重新扫描、手动检测或安装 Java 会立即失效缓存，外部安装/卸载无需重启启动器。启动时若未找到可用 Java、指定路径失效或版本低于要求，首页与实例管理页会弹出「Java 运行环境未就绪」，显示诊断原因与所需/推荐版本；点「一键安装 Java N」自动下载安装对应的 Adoptium Temurin JRE（优先清华 TUNA 镜像、失败回退官方源，按 API 的 SHA256 校验），设为默认运行时、清除该实例失效的 Java 路径覆盖后自动重试启动。
- 启动参数按版本 JSON 的 `arguments.jvm` / `arguments.game` 拼装（旧版走 `minecraftArguments`），替换账户、资源、classpath、natives、日志配置占位符；Windows 下用 `java.exe` 配合 `CREATE_NO_WINDOW` 启动，以便捕获 stdout/stderr 写入实例日志。垃圾回收器可在「设置 → Java 运行时」选择：自动模式优先采用版本 JSON 的 `arguments.default-user-jvm`（含 OS 版本范围过滤），无官方建议时回退 G1GC；也可强制 G1GC、ZGC、分代 ZGC 或不注入 GC 参数。额外 JVM 参数按引号感知规则切分，支持单/双引号、空格值与 Windows 路径，未闭合引号会在启动前报错。
- 旧版加载器的 natives 与 Java 兼容性：启动前按合并后的版本 JSON，把当前平台符合 `rules` 的 native JAR 解压到 `versions/<实例>/natives`（仅缺少时解压），加载器子实例无需手工复制父版本 natives；实测修复了 1.12.2 OptiFine / LiteLoader 因实例目录缺少 LWJGL 2 本地库而 `UnsatisfiedLinkError: no lwjgl64` 秒退的问题。对于 `mainClass=net.minecraft.launchwrapper.Launch` 且依赖旧 `net.minecraft:launchwrapper:` 的实例（OptiFine 1.12.2、LiteLoader 1.12.2、旧 Forge 等），Java 9+ 会因 `Launch` 强转系统类加载器而崩溃：`launch_environment` 与 `start_game` 在启动前检测并返回可操作提示，推荐安装 Temurin JRE 8；该提示走现有「Java 运行环境未就绪」弹窗，安装后设为默认 Java 8 并重试。带 `optifine:launchwrapper-of:` 的现代 OptiFine 和现代 Forge/NeoForge 不受此限制。
- `inheritsFrom` 会递归合并父版本：库按 `name` 去重覆盖，`arguments` 追加，其余字段子版本优先；classpath 使用父版本的客户端 jar。
- 账户来自本机账户配置：离线账户 UUID 由用户名按 Java OfflinePlayer 规则派生；微软账户走设备码授权，令牌到期前 5 分钟自动刷新。Windows 下 access/refresh token 使用当前用户 DPAPI 加密后写入 `accounts.json`，旧明文文件首次加载时自动迁移；OAuth 刷新返回轮换后的 refresh token 时先落盘再继续 Xbox/Minecraft 验证，后续步骤失败也不会丢失新令牌。刷新网络阶段不持有账户锁，返回后只更新目标账户；第三方 Yggdrasil 账户使用登录返回的 accessToken 与服务器地址启动，不走微软刷新。单个账户令牌无法解密时只清空该账户令牌并保留其用户名、UUID、类型与服务器，不再整库回退；损坏的 JSON 会重命名为 `accounts.json.corrupt-<时间戳>` 后以默认账户启动。`accounts.json` 通过同目录临时文件写入、`sync_all` 后原子替换，避免写入中断产生截断文件。
- 游戏输出写入 `versions/<实例>/logs/turf-launcher.log`，Minecraft 自身日志仍在 `versions/<实例>/logs/latest.log`。启动日志达到 5 MiB 时在下次启动前轮转为 `turf-launcher.log.1`（仅保留一份备份），日志尾部与弹窗只读取文件末尾最多 1 MiB，避免整文件载入内存。每个游戏进程有独立监视线程：启动后等待 1.5 秒确认进程仍存活，秒退会直接作为启动失败返回退出码与日志归因；运行期间退出会发出 `game://exited`，记录退出码并自动分析异常退出日志，界面显示异常原因、处理建议与会话日志尾部，正常退出只移除运行项。启动前为缺失语言的 `options.txt` 补默认项时，仅在两项都缺失时原子写入；读取失败（非 UTF-8 或被占用）会跳过补全并保留原文件，已有两项时不再重写。
- 启动前检查、JVM 参数和界面展示共用后端的运行时内存解析：自动模式取可用物理内存的一半，向下取整到 1 GiB 并限制在 2–16 GiB，读取失败回退 4 GiB；自定义模式和实例内存覆盖优先。设置页、首页、预检与真正传给 JVM 的 `-Xmx` 使用同一结果；同一实例不允许重复启动。`start_game` 在账户刷新前先登记启动中实例占位，删除、重命名等操作同时检查运行中与启动中；并发或取消后立即重试不会创建第二个进程。预检在「校验文件」开启时对依赖与资源做 SHA1 校验，逐个核对旧版 natives 解压文件是否齐全，并按与启动一致的刷新计划检查账户是否就绪。
- 实例隔离兼容旧配置：显式写入 `turf.json` 的 `isolated:false` 的旧实例继续使用全局游戏目录，资源页与日志分析读取同一根目录；新实例或缺失标记的实例固定使用 `versions/<实例>`。实例概览会显示「旧版兼容」。
- 游戏配置：`read_game_options` / `set_game_option` 读取当前实例 `options.txt`（隔离实例在 `versions/<id>/options.txt`，其它在游戏根），解析同时接受 `key:value` 与旧 `key=value`，写回统一 `key:value`，保留未知键、注释、空行与值内冒号/等号；非法键或含换行/NUL 的值被拒绝，写入由模块内同目录临时文件 + `MoveFileExW`（Windows）原子替换。`list_game_servers` / `add_game_server` / `remove_game_server` 读写 `servers.dat`（gzip 压缩 NBT，同时接受兼容裸 NBT），根 compound 除 `servers` 外字段、根名与每条服务器未知字段均保留；按 `address`（忽略 ASCII 大小写）原位更新首条、合并新增或删除全部匹配；完整支持 12 种 NBT 标签与 Java Modified UTF-8（含 emoji/NUL）。`discover_lan_worlds` 在阻塞线程监听 `224.0.0.0:4445` UDP 组播，解析 `[MOTD]…[/MOTD][AD]port[/AD]` 并按源地址/IPv6 方括号格式化显示地址；未实现 SRV 查询。实例页侧栏「其他」分组下的「游戏配置」页提供以上选项搜索/编辑、新增选项、添加/移除服务器与扫描局域网世界。
- 离线账户 UUID 使用 Java `UUID.nameUUIDFromBytes(("OfflinePlayer:"+name).getBytes(UTF_8))` 的 **MD5** 规则并设置 version 3 / RFC 4122 variant（`Player → a01e3843-e521-3998-958a-f459800e4d11`）；旧 SHA-1 实现已移除。
- 首页启动可取消：补全等待阶段取消会停止前端后续流程，并调用后端取消当前实例的补全任务；只读预检请求不能中断，但返回结果会被丢弃。提交 `start_game` 请求后取消按钮立即禁用，避免进程已创建却被界面隐藏。
- 首页与实例页的启动按钮调用同一命令；运行页通过 `game_process_stats` 读取真实 PID、工作集/峰值/提交内存、占整机 CPU（两次采样归一化到逻辑核数，首次为 `—`）与句柄数，并保留约 48 秒的内存/CPU 趋势；每个进程独立采样与展示。结束进程需二次确认：Windows 下每个游戏进程加入独立 Job Object，先向该 PID 的可见窗口发送 `WM_CLOSE` 并最多等待 2 秒优雅退出；超时后优先 `TerminateJobObject` 清理整棵进程树，再回退 `taskkill /T /F` 或直接终止子进程，随后等待监视线程确认退出并清理运行项。

## 微软登录应用 ID

1. 在 [Microsoft Entra 管理中心](https://entra.microsoft.com/) 打开「应用注册 → 新注册」。应用名称可用 `Glimmer`，账户类型选择「仅个人 Microsoft 帐户」。注册后在「概述」复制「应用程序（客户端）ID」。[注册说明](https://learn.microsoft.com/zh-cn/entra/identity-platform/quickstart-register-app)
2. 在该应用的「身份验证 → 高级设置」中将「允许公共客户端流」设为「是」并保存。Glimmer 使用[设备码流程](https://learn.microsoft.com/zh-cn/entra/identity-platform/scenario-desktop-app-registration)，无需配置重定向 URI 或创建客户端密钥。若申请验证码时返回 `AADSTS70002` 或 `AADSTS7000218`，说明此开关尚未开启或未保存。
3. 注册应用后还需通过 [Minecraft AppID 审核](https://aka.ms/mce-reviewappid) 才能访问受限服务。审核要求在允许游戏前完成身份验证并确认游戏所有权。Glimmer 允许离线账户直接启动，提交前需处理这一限制，并如实说明各登录方式的验证流程。
4. 在桌面端「设置 → 启动器设置 → 微软登录应用 ID」粘贴客户端 ID，按 Enter 保存。留空时使用编译时嵌入的 `GLIMMER_MICROSOFT_CLIENT_ID`：仓库的 `.cargo/config.toml` 为正式构建提供 Glimmer 的公开客户端 ID，外部环境变量可覆盖它，修改后 Cargo 会重新构建。运行时设置优先于构建默认值。在「账户管理 → 添加账户 → 微软账户」点击「获取验证码并登录」，应用会复制一次性验证码并打开微软授权页面，使用拥有 Java 版的个人微软账户在浏览器完成授权。

微软登录尚未用真实账户完成端到端验证。离线账户不能通过要求正版验证的服务器认证。第三方账户令牌过期后需重新登录。

## 遥测与网络

- 默认 `telemetry=false`，不会发送启动计数。可在「设置 → 日志与诊断 → 匿名启动统计」显式开启；开启后每次成功启动只向自建更新服务发送一次无载荷计数请求，不包含账户、实例、文件或日志内容。前端与后端都检查该开关。
- 公告与更新说明中的外部链接只允许 `http/https`；Windows 下由 `rundll32 url.dll,FileProtocolHandler` 以独立参数打开，不经 `cmd.exe`，查询串中的 `&` 不会被解释为命令分隔符。

## 说明

`src/data.ts` 仍保留少量原型数据：首页启动步骤文案与部分设置项。账户、实例资源、世界、日志与运行内存均来自 Rust 后端。
