<h1 align="center">
  <img src="docs/assets/glimmer.svg" width="100%" alt="Glimmer.Turf · Minecraft Java 版桌面启动器">
</h1>

<p align="center">
  <strong>Glimmer.Turf 是一款面向 Windows 的 Minecraft Java 版启动器</strong><br>
  给不同存档和服务器各建一个实例，分开管理游戏版本、加载器和模组。下次打开就能继续玩。
</p>

<p align="center">
  <a href="src-tauri/tauri.conf.json"><img src="docs/assets/version.svg" alt="Glimmer v0.2.3"></a>
  <a href="#从源码运行"><img src="docs/assets/windows.svg" alt="Windows"></a>
  <a href="src-tauri/Cargo.toml"><img src="docs/assets/rust.svg" alt="Rust"></a>
  <a href="src-tauri/tauri.conf.json"><img src="docs/assets/tauri.svg" alt="Tauri 2"></a>
  <a href="package.json"><img src="docs/assets/react.svg" alt="React 19"></a>
  <a href="tsconfig.app.json"><img src="docs/assets/typescript.svg" alt="TypeScript 6"></a>
  <a href="LICENSE"><img src="docs/assets/license.svg" alt="GPL-3.0-only"></a>
</p>

<p align="center">
  <a href="#第一次启动">第一次启动</a> ·
  <a href="#从源码运行">从源码运行</a> ·
  <a href="docs/guides/启动器使用与开发.md">使用指南</a> ·
  <a href="docs/README.md">开发文档</a> ·
  <a href="https://github.com/shenwei322/Glimmer.Turf/issues">反馈问题</a>
</p>

## 第一次启动

1. **选账户。** 在「账户管理」里添加或切换账户。使用微软账户前，请先[配置应用 ID](docs/guides/启动器使用与开发.md#微软登录应用-id)。离线账户无法加入要求正版验证的服务器。
2. **装游戏。** 进入「下载中心 → 原版游戏」，选择版本并为实例命名。可以直接安装原版，也可以一起安装 Fabric、Quilt、Forge 或 NeoForge 等加载器。
3. **开始游戏。** 回到首页，确认实例、Java 版本和内存，点击「启动游戏」。如果缺少匹配的 Java，按提示安装 Temurin 即可。

## 管理你的游戏

| 想做什么 | 在哪里操作 |
| --- | --- |
| 给朋友的服务器单独配一套模组 | 在「实例管理」复制已有实例，或在「下载中心」用新名称安装同一游戏版本。 |
| 给实例添加光影、资源包或模组 | 在「下载中心」选择资源和目标实例，安装前查看版本兼容性、依赖与同名文件提示。 |
| 更新模组前留个备份 | 先关闭游戏，再在「实例管理」把实例导出为 ZIP。 |
| 排查启动失败或卡顿 | 在实例详情查看启动日志。游戏运行时，点击侧栏「运行中」查看 CPU 占用、内存峰值和趋势图。 |

[下载与断点续传](docs/guides/启动器使用与开发.md#下载) · [加载器兼容性](docs/guides/启动器使用与开发.md#加载器) · [启动与诊断](docs/guides/启动器使用与开发.md#启动) · [遥测与网络](docs/guides/启动器使用与开发.md#遥测与网络)

## 从源码运行

Windows 开发环境需要 Node.js 24、npm、Rust 稳定版，以及 [Tauri 2 的 Windows 构建依赖](https://v2.tauri.app/start/prerequisites/)。在仓库根目录打开两个终端。

**终端一** 安装依赖并启动前端，保持服务运行在 [localhost:5173](http://localhost:5173)。

```sh
npm ci
npm run dev
```

**终端二** 启动桌面窗口。下载、账户和游戏启动等功能需要桌面端的 Rust 服务。

```sh
npm run tauri -- dev
```

### 构建与检查

[![Windows CI](https://github.com/shenwei322/Glimmer.Turf/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/shenwei322/Glimmer.Turf/actions/workflows/ci.yml)

| 命令 | 用途 |
| --- | --- |
| `npm run lint` | 检查前端代码 |
| `npm run build` | 检查 TypeScript 并构建前端 |
| `npm run tauri -- build` | 构建桌面应用和安装包 |

[Rust 测试命令与验证范围](docs/guides/启动器使用与开发.md#验证与-ci) · [下载和安装原理](docs/guides/下载版本与安装加载器原理.md) · [贡献指南](rules/CONTRIBUTING.md)

## 开源协议

Glimmer.Turf 的原创源码采用 **[GNU 通用公共许可证第 3 版](LICENSE)**，仅适用第 3 版（`GPL-3.0-only`）。分发修改版或二进制文件时，请遵守协议中有关保留声明、授权和提供对应源码的条款。

第三方依赖、游戏素材、头像与商标各自遵循其权利方的授权条款。Glimmer.Turf 是独立开发的非官方启动器，与 Mojang 或 Microsoft 没有隶属关系。
