[中文](README.md) | [English](README_en.md)

<div align="center">

<img src="art/icon.png" width="140" alt="NeoWarp Logo"/>

# NeoWarp

**基于 [TurboWarp Desktop](https://github.com/TurboWarp/desktop) 二次开发的全功能 Scratch 编辑器**

在保留 TurboWarp 高性能编译器与扩展生态的基础上，加入了 AI 编程助手、多人协作、手机编程、多设备接续、全套效率工具，以及更现代的视觉体验。

![License](https://img.shields.io/badge/License-GPL--3.0-blue)
![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)
![Electron](https://img.shields.io/badge/Electron-41-47848F)
![Based on](https://img.shields.io/badge/Based%20on-TurboWarp%20Desktop-ff4c4c)

</div>

---

## 项目简介

**NeoWarp** 是一个使用 Electron 构建的离线 Scratch 3 编辑器，基于 [TurboWarp/desktop](https://github.com/TurboWarp/desktop) 二次开发。
它完整继承了 TurboWarp 的 JS / Wasm 编译器、海量扩展、Addon 插件、Packager 打包器、深色模式等核心能力，并在此之上针对 **AI 辅助创作**、**多人协作**、**工作流** 与 **视觉体验** 进行了大量增强与定制。

适用于：

- 需要离线编写、运行 Scratch 项目的用户
- 希望用 AI 辅助编写和修改积木脚本的创作者
- 需要多设备、多人协同创作的小团队与课堂
- 需要在手机与电脑之间快速接续项目、把作品发到手机试玩的用户
- 对编辑器视觉与交互有更高要求的使用者

---

## 功能总览

### AI 助手（NeoWarp AI）

通过独立窗口与编辑器深度联动的 AI 编程助手：

- **51 个内置工具**：读取项目结构、增删改积木脚本、管理造型 / 声音 / 变量 / 列表、安装与热加载自定义扩展、点击绿旗运行、读取运行状态、舞台截图（含变量 / 列表显示框与询问输入框的完整截屏）、调整变量 / 列表显示框位置、设置变量显示方式（正常 / 大字 / 滑杆）、联网搜索等
- **自研积木 DSL**：AI 以 `opcode 参数` 的文本形式精确描述积木脚本，经编辑器 opcode schema 校验后才应用到工作区，支持新增、插入、整体替换脚本、把已有积木包进循环、修改输入与下拉框、删除等增量操作，修改精确落到具体积木。一批操作全部校验通过后才应用，每次改动都附带脚本修改前后的对比，新脚本自动摆放在积木区的空白处
- **工程快照**：AI 在每一轮都能看到整个工程的最新状态，形式与它编写积木时使用的 DSL 相同，每块积木带有可以直接引用的编号；快照有体积上限，很大的工程只给出概要
- **一键撤销 AI 修改**：AI 的每次改动按积木脚本 / 变量 / 角色属性等单元记账，撤销时只回退 AI 改过的部分，你自己之后手动改的内容原样保留
- **多模态支持**：可将舞台截图（普通截屏或带变量 / 列表显示框、滑杆与提问输入框的完整截屏）发给模型"看到"运行效果，支持图片与 `.md` / `.txt` / `.pdf` / `.csv` 文件附件
- **内置联网搜索**：DuckDuckGo / Bing / Wikipedia 多源聚合
- **从 URL 添加素材**：直接通过图片 URL 添加造型与精灵
- **待办联动**：复杂任务自动拆解为步骤卡片，执行进度实时更新
- 多会话管理、思维链展示、流式输出、JSON 一键应用、用量与上下文构成统计、思考强度调节

### NeoWarp SOLO

一个"纯 AI"工作台，没有传统编辑器界面：

- 直接对 `.sb3`、`.np1` 或 JavaScript 扩展项目下达 AI 指令，由后台隐藏编辑器提供 VM 与工具支持
- 独立舞台弹窗：绿旗 / 暂停 / 停止控制、变量监视器（正常 / 大字 / 滑杆）、项目"询问并等待"问答框
- 点击保存后修改写回原文件：按原文件的格式保存，第一次覆盖之前在同目录留一份 `.bak` 备份；有未保存的修改时关闭窗口会提示；工程文件加载失败时不会保存，避免覆盖原文件
- JS 项目支持局部修改：只替换指定的一段代码，其余内容保持不变，写入前检查语法

### 多人协作

- **发起 / 加入**：一端作为主机开启房间（默认端口 8080，需设置房间密码），其他设备输入地址加入，也可**自动扫描发现**同一局域网内的房间
- **权限控制**：主机可为访客配置"添加扩展 / 删除扩展 / 删除精灵"等权限
- **实时聊天**：内置 iOS 风格聊天区，协作沟通无需离开编辑器
- **项目实时同步**：任何一端的修改即时同步给所有人
- **稳定连接**：PBKDF2 挑战-响应认证（密码不经过网络传输，每次握手使用一次性随机数）、心跳检测、认证超时与超大帧防护

> 协作通信使用局域网 `ws://`，没有传输层加密。认证保证密码不出本机、抓到的握手无法重放，但录下握手的人仍可按 PBKDF2 成本离线猜测弱口令；请使用长随机密码，并仅在可信局域网内使用。

### 手机编程

- **扫码即连**：AI 助手一键生成二维码，手机扫码后在浏览器中获得与桌面**完全一致**的 AI 聊天界面
- **桌面为唯一数据源**：手机端的对话、流式输出与命令执行全部实时同步回桌面编辑器，躺着也能给项目下发积木指令
- **手机预览**：通过局域网（默认端口 8601）将当前项目导出为独立播放器，手机扫码即可试玩运行效果

### 多设备协同（接续）

- **手机 → 电脑**：主页「多设备协同」面板展示二维码，手机版 NeoWarp 扫码后即可把 `.sb3` 项目或扩展 `.js` 传到电脑；桌面确认后保存到「下载/NeoWarp Handoff」，并自动用对应编辑器打开
- **电脑 → 手机**：编辑器「更多 → 接续」或扩展编辑器的「接续」按钮，会先保存当前项目 / 扩展，再生成二维码供手机下载
- **二维码即会话**：界面只展示二维码、不出现 URL；令牌与发起设备绑定，10 分钟过期，关闭面板立即失效，其他设备即使拿到令牌也无法接管
- **双向确认**：手机上传需要桌面端明确同意，拒绝后该设备 60 秒内不能重复请求；手机首次下载同样需要桌面确认
- **稳传大文件**：仅接受局域网私网来源，上传 / 下载均支持断点续传，可选 SHA-256 完整性校验，校验不通过的文件不会落盘

### 主页（Home）

应用启动页与调度中心：

- 快速操作：NeoWarp SOLO、新建项目 / 新建扩展、打开文件、图像编辑器、发起 / 加入协作、多设备协同
- 最近项目列表、时段问候语
- 可在桌面设置中自定义主页 Logo、文字与背景图

### 扩展编辑器

面向扩展开发者的内置 IDE：

- 基于 **Monaco**（VS Code 同款内核）的多标签 JavaScript 编辑器，内置 NeoWarp 扩展模板
- 一键"添加到项目"（注入到任意打开的编辑器窗口）或存入"我的扩展"库
- 右侧 **AI 面板**可弹出 / 停靠，帮你编写和调试 TurboWarp 扩展；支持「允许 AI 直接改代码」开关与局部替换，修改自动写入编辑器，可随时 Ctrl+Z 撤销
- **积木预览**：解析扩展 `getInfo()` 中的积木定义，以真实积木外观在侧栏渲染，可弹出独立窗口，改完代码一键刷新

### 图像编辑器

独立的图片编辑窗口，一款 Photoshop 风格的分层图像编辑器：菜单栏 + 工具选项栏 + 状态栏三段式布局，左侧 14 种工具（移动 / 矩形选框 / 套索 / 魔棒 / 裁剪 / 吸管 / 画笔 / 橡皮擦 / 油漆桶 / 渐变 / 文字 / 形状 / 缩放 / 抓手），右侧为颜色、图层、历史记录、调整、滤镜、属性面板。

- **图层**：栅格 / 形状 / 文字 / 调整图层，16 种混合模式、不透明度、可见性与锁定、缩略图、双击重命名，以及新建 / 复制 / 删除 / 栅格化 / 合并向下 / 排列
- **调整与滤镜**：非破坏性调整（亮度 / 对比度 / 饱和度 / 色相 / 模糊 / 去色 / 棕褐 / 反相）与滤镜预设；破坏性滤镜（高斯模糊 / 锐化 / 马赛克 / 杂色 / 浮雕 / 查找边缘 / 阈值 / 色调分离 / 棕褐 / 黑白）
- **选区**：矩形选框、套索、魔棒，支持加选 / 减选 / 反选 / 羽化与蚂蚁线动画
- **变换与图像**：自由变换（缩放 / 旋转）、图像大小、画布大小（九宫格定位）、旋转 90°/180°、水平 / 垂直翻转、裁剪到选区、拼合图像
- **颜色**：HSV 取色器 + HEX / RGB 输入 + 色板，前景 / 背景色与快速交换
- **历史记录**：带步骤名的可撤销 / 重做历史，可点击任意步骤回退
- **导出到 Scratch 项目**：当有 Scratch 项目打开时，菜单栏出现「导出到 Scratch 项目」入口，可选择某个已打开项目里的角色，把当前图片导入为其造型，或直接导入为新角色
- 打开与导出 PNG / JPG / WebP；桌面版经系统文件对话框，网页版经文件系统 API / 下载
- **AI 图片编辑助手**：用自然语言直接改图，内置 19 个编辑工具（图层增删 / 排序 / 属性、形状与文字、笔迹绘制、区域擦除 / 填充、颜色与滤镜、裁剪、撤销重做、拼合图像等），支持流式对话与工具调用；面板顶部可直接切换模型，与 AI 助手共用模型配置

### 效率工具窗口

- **待办清单**：轻量待办事项，支持到点系统通知提醒
- **项目分析**：积木分类占比环形图、复杂度 / 代码质量 / 健康度评估，可导出为图片
- **任务管理器**：系统 CPU / 内存实时曲线，以及每个精灵的 CPU 占用排行
- **独立舞台（Detached Stage）**：将舞台弹出为独立窗口（2x 缩放、输入回传），适合双屏演示与调试
- **数据预览**：以独立小窗口预览项目产生的 `data:` URL 内容

### 编辑器视觉与个性化（对上游的深度定制）

- **积木圆角半径可调**，运行时即时生效；扩展勾选框改为圆形
- **代码区 / 舞台区自定义背景图**
- **全屏舞台增强**：全屏时顶部菜单栏保持可用，绿旗 / 暂停 / 停止 / 退出全屏按钮竖排在舞台左上方外侧，不再遮挡舞台
- **"无限画布绘制"**选项（解除画图编辑器画布尺寸限制）
- 素材库支持**固定（置顶）**与右键菜单
- **从 URL 添加精灵 / 造型**（支持本地路径、全角标点自动纠正、魔数格式识别）
- 画图编辑器增强：**智能对齐参考线**、箭头 / 双箭头 / 心形 / 梯形 / 三角形等新形状工具、圆角矩形圆角与曲率可调
- 全套 **"液态玻璃" UI**：主页、AI 助手、待办清单、任务管理器等界面采用毛玻璃质感与过渡动画

### AI 模型支持

- 支持 **OpenAI / Anthropic / Ollama / 自定义** API 格式，预设并识别 DeepSeek、智谱 GLM、Kimi、Google Gemini、通义千问、华为盘古、SenseNova、MiniMax、腾讯混元、NVIDIA、阶跃 StepFun 等品牌；模型选择器按渠道分组并显示品牌标识
- API Key 仅保存在本地 `tw_config.json`，AI 请求经主进程代理转发，不经过第三方服务器
- AI 助手 / SOLO / 扩展编辑器 / 图片编辑器**共享同一套模型配置**，在桌面设置中统一管理；图片编辑器还可在面板内直接切换

### 兼容与生态

- 完整保留 TurboWarp：**JS / Wasm 编译器**、深色模式、**Addon 插件系统**、**Packager 打包器**（离线内置，可打包 HTML / ZIP / EXE 等）、全部官方扩展
- 扩展文档、素材库、打包器全部**本地化**，离线可用
- **NeoWarp Expands 本地扩展库**：放在 `Expands/` 目录下的自定义扩展通过 `nw-expands://` 协议加载，出现在扩展库的"NeoWarp"标签页（附带 Punycode 转换扩展示例）

### 桌面集成

- 每日更新检查（GitHub Releases，可关闭）
- **Discord Rich Presence**：向 Discord 展示当前项目名与创作时长
- 最近项目记录（可在主页一键打开）
- 桌面设置：浅色 / 深色 / 跟随系统主题、摄像头与麦克风选择、硬件加速、后台节流、绕过 CORS、拼写检查等

---

## 文件格式

原生支持打开 / 关联以下格式：

| 扩展名 | 说明 |
| --- | --- |
| `.np1` | NeoWarp 项目（未压缩，**默认保存格式**） |
| `.npnp` | NeoWarp 加密项目（AES-256-GCM + PBKDF2 密码加密） |
| `.viewsb3` | NeoWarp 只读项目（免密封装加密，仅供舞台展示；应用自动解密，不用于防止逆向提取） |
| `.sb3` | Scratch 3 Project |
| `.js` | NeoWarp 扩展（由扩展编辑器打开） |

---

## 架构与安全

- 编辑器、主页、AI 助手、协作、SOLO 等 **20 余种窗口**全部通过 `tw-*` 自定义协议加载，与主进程解耦；本地素材库（`tw-library`）与扩展画廊（`tw-extensions`）以 Brotli 压缩内置，离线可用
- 全进程启用 **Electron 沙箱**，禁用 webview，剪贴板 / 通知等敏感权限逐窗口审批
- AI 请求经 `tw-ai-proxy` 主进程代理转发（绕过 CORS），密钥不出本机
- 接续服务（`handoff-server.js`）按需启动在随机端口，仅接受私网来源；令牌常数时间比较、10 分钟过期，认证与接续请求均有限流

---

## 下载与安装

请前往项目的 [Releases](https://github.com/NeoWarpEditor/NeoWarp/releases) 页面下载与系统匹配的安装包：

| 平台 | 安装包 |
| --- | --- |
| **Windows** | `NeoWarp-Setup-x.y.z-x64.exe`（NSIS 安装版）/ `NeoWarp Portable x.y.z x64.exe`（便携版，解压即用） |
| **macOS** | `NeoWarp-Setup-x.y.z.dmg`（Universal，支持深色模式） |
| **Linux** | `NeoWarp-linux-x64-x.y.z.deb` / `.AppImage` / `.tar.gz` |

> 由于本项目是个人二次开发作品，发布渠道与签名策略可能与上游 TurboWarp 不同，请以实际发布的 Releases 为准。

---

## 移动端版本

NeoWarp 的移动端客户端：

- **NeoWarp for Android**：[NeoWarpEditor/NeoWarp-for-Android](https://github.com/NeoWarpEditor/NeoWarp-for-Android)
- **NeoWarp for HarmonyOS**：[NeoWarpEditor/NeoWarp-for-HarmonyOS](https://github.com/NeoWarpEditor/NeoWarp-for-HarmonyOS)

---

## 从源码构建

```bash
git clone --recursive https://github.com/NeoWarpEditor/NeoWarp.git
cd NeoWarp
npm install              # 安装依赖（自动执行 patch-package 应用补丁）
npm run fetch            # 下载素材库、打包器与扩展资源
npm run webpack:compile  # 编译渲染进程（开发时可改用 webpack:watch）
npm run electron:start   # 启动编辑器
npm run electron:build   # 打包安装程序
```

> 需要 Node.js 与 npm；`docs/screenshots` 为 git 子模块，若克隆时未加 `--recursive`，请补执行 `git submodule update --init`。

AI 助手工具链脚本：

| 命令 | 说明 |
| --- | --- |
| `npm run ai:schema` | 从 scratch-blocks 生成积木 opcode schema 并写入编辑器 |
| `npm run ai:prompt` | 构建并写入 AI 系统提示词 |
| `npm run ai:check` | 校验 schema 与系统提示词是否为最新 |
| `npm run ai:test` | 运行 DSL 往返与校验、积木操作、工程上下文、运行反馈、工具调用顺序、SOLO 的 JS 工具、数据工具、流式重试、上下文压缩和撤销日志的回归测试 |

---

## 项目结构

```
├── src-main/              # Electron 主进程：窗口、协议、协作 / 接续服务器、手机同步、AI 模型配置
│   └── windows/           # 20+ 种窗口（编辑器、主页、SOLO、AI 助手、协作、扩展编辑器……）
├── src-preload/           # 各窗口的 contextBridge 预加载脚本
├── src-renderer/          # 各窗口页面（HTML / CSS / JS）
├── src-renderer-webpack/  # 内嵌 scratch-gui 编辑器源码（含 AI 工具执行器 desktop-hoc.jsx）
├── patches/               # patch-package 补丁（scratch-gui / scratch-vm / scratch-blocks / scratch-paint）
├── Expands/               # NeoWarp 本地扩展库（nw-expands:// 协议提供）
├── scripts/               # 构建、资源下载与 AI DSL 工具链脚本
├── docs/                  # 官网、隐私政策与手机版接续协议等文档
└── release-automation/    # 多平台打包与发布自动化
```

---

## 致谢

- [TurboWarp / desktop](https://github.com/TurboWarp/desktop) — 提供了本项目绝大部分基础能力
- [TurboWarp / scratch-gui](https://github.com/TurboWarp/scratch-gui) — 编辑器界面
- [TurboWarp / extensions](https://github.com/TurboWarp/extensions) — 扩展生态
- [Scratch Team](https://scratch.mit.edu) — 创造了 Scratch
- [Electron](https://www.electronjs.org/) / [React](https://react.dev/) / [Webpack](https://webpack.js.org/) / [Monaco Editor](https://microsoft.github.io/monaco-editor/) 等开源项目

---

## 许可证

本项目基于 **GNU General Public License v3.0** 发布，详见 [LICENSE](./LICENSE) 文件。

---

## 联系

- 作者：Shiyuan
- GitHub：[NeoWarpEditor/NeoWarp](https://github.com/NeoWarpEditor/NeoWarp)
- 网站：[np.sy1.top](https://np.sy1.top)
- QQ 交流群：**517453896**

> 如果你发现了 Bug 或有功能建议，欢迎提交 Issue 或 Pull Request，或加入 QQ 群与作者直接交流。

## Star History

<a href="https://www.star-history.com/?repos=NeoWarpEditor%2FNeoWarp&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=NeoWarpEditor/NeoWarp&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=NeoWarpEditor/NeoWarp&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=NeoWarpEditor/NeoWarp&type=date&legend=top-left" />
 </picture>
</a>
