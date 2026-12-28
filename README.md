# ChatGPT 智能卡片导出工具（Tampermonkey 用户脚本）

在 ChatGPT 页面为「智能卡片」、含表格/图形的 Markdown 小节、图文组合行追加一组轻量工具栏，把卡片导出为 **HTML / SVG / PNG / 源码**，方便粘贴到 PowerPoint、Word 或设计工具。

## 功能

| 按钮 | 作用 | 适用场景 |
| --- | --- | --- |
| 复制为 HTML | 把当前可见内容序列化为自带内联样式的 HTML 写入剪贴板 | **粘贴到 PPT / Word**：链接保持可点击、文字与数值可编辑 |
| 复制 SVG | 把整卡/整节合成为一张完整 SVG 矢量图写入剪贴板 | 浏览器、Illustrator、Figma 等支持 SVG 的工具 |
| 复制 PNG | 把整卡/整节光栅化为 PNG 写入剪贴板 | 兼容性备用，不可取消组合 |
| 复制源码 | 复制 SVG XML 源码文本 | 代码编辑、调试 |
| 下载 SVG | 下载 `.svg` 文件 | 本地归档 |

支持三种挂载位置：

- 智能卡片 `div[data-d-component="card"]`（含 `box[data-d-has-border]`）
- 含表格或图形的二级标题小节（`h2`）
- 「图片 + 右侧文字/链接」组合行 `[data-d-component="row"]`

## 安装

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 扩展。
2. 新建脚本，粘贴 [`chatgpt-card-export.user.js`](./chatgpt-card-export.user.js) 的内容并保存（或直接用 Tampermonkey 打开该文件的 raw 链接安装）。
3. 打开 `https://chatgpt.com/*`，卡片右上角会出现半透明工具栏。

所需权限：`GM_setClipboard`（文本/HTML 剪贴板兜底）、`GM_xmlhttpRequest`（读取卡片中已显示的公开图片并内嵌为 data URI）。

## 与 PowerPoint 配合

**重要：PowerPoint 粘贴 SVG 或对 SVG 执行「转换为形状」时会移除 SVG 内的 `<a>` 超链接**（Office 会提示为安全起见移除交互内容，实测 PowerPoint 16 Build 20326 粘贴后与转换后超链接数均为 0）。因此：

- **需要链接可点击** → 用「复制为 HTML」，再到 PPT 中粘贴。PowerPoint 会把 HTML 转成原生可编辑文本框/表格，超链接变成 PPT 原生链接。
- **需要矢量卡片外观** → 用「复制 SVG」粘贴并「转换为形状」，但超链接需在 PPT 中手动补；复制成功提示会给出提醒。

### 计算器类卡片

截图/页面中的输入框、下拉框、计算结果会**冻结为当前显示值**（例如「包被孔数 35」「每孔体积 300」「231.0 μL」「11.319 mL」），粘贴到 PPT 后是可编辑文本，**不会重新计算**。计算逻辑属于 ChatGPT 页面脚本，任何静态导出（SVG/PNG/HTML）都无法带走。

HTML 粘贴后的版式由 PowerPoint 的 HTML 导入器按流式排版决定：保留字体、颜色、边框、圆角、表格与链接，但不会保留两列网格等复杂布局。

## 在 PowerPoint 里嵌入可计算页面（Web Viewer）

静态导出（SVG/PNG/HTML 剪贴板）只能冻结当前数值，不能重算。如果需要在放映时现场改数字自动计算，可用独立 HTML 页面 + PowerPoint 的 Web Viewer 加载项：

- 示例页面：[`pll-calculator.html`](./pll-calculator.html)（PLL 包被液计算器，纯静态、无外部依赖）
- 在线地址（GitHub Pages）：<https://ltj-github.github.io/chatgpt-card-export/pll-calculator.html>
- 使用步骤：PowerPoint → 插入 → 获取加载项 → 搜索并添加 **Web Viewer** → 粘贴上面的地址 → 调整位置和大小；放映时即可输入孔数/选择每孔体积并实时重算
- 限制：需要 Microsoft 365 订阅与联网；不是原生对象，不能设置动画，打印/导出 PDF 不包含加载项内容

计算口径：总体积 = 孔数 × 每孔体积 × 1.1（10% 移液损耗）；PLL 原液 = 总体积 ÷ 50（5 mg/mL → 0.1 mg/mL）；无菌稀释液 = 总体积 − PLL 原液。

### 本地（离线）用法

- **浏览器离线计算**：直接双击本地的 `pll-calculator.html`，`file://` 下功能与在线版一致
- **PPT 内离线可算**：`pll-calculator.xlsx`（C2 填孔数、F2 选每孔体积，B5/E5 为公式实时重算）；PPT 里「插入 → 对象 → 由文件创建」选中它。双击对象可在 Excel 中改数字并自动重算，关闭后 PPT 显示更新后的结果；放映视图下不能直接输入
- **Web Viewer 不支持本地路径**：只接受 `http(s)://` 网址，`file://` 会被拒绝；用 `localhost` 需自行常驻本地服务器，不算纯离线

## 版本说明

- **4.0.0**
  - 移除「导出 HTML」与「导出 PPT（PPTX）」功能及相关入口、偏好设置、图标与依赖授权
  - 新增「复制为 HTML」：粘贴到 PPT/Word 保留原生超链接与可编辑文字（修复复制到 PPT 后超链接丢失的问题）
  - 「复制 SVG」在含链接时提示改用「复制为 HTML」
- **3.1.4** 及以前：SVG / HTML / PPTX 导出（见 git 历史）

## 目录结构

```
chatgpt-card-export.user.js   # 唯一的用户脚本源码（无构建步骤）
pll-calculator.html           # PLL 包被液计算器独立页面（配合 Web Viewer / GitHub Pages / 本地浏览器）
pll-calculator.xlsx           # PLL 包被液计算器 Excel 版（公式实时重算，可嵌入 PPT 离线使用）
README.md
```

## 开发

- 语法检查：`node --check chatgpt-card-export.user.js`
- 核心入口是 `run()`，可重复执行（会先销毁旧实例）；`globalThis.__tabbitCardSvgExport__` 暴露 `scan / destroy / build / buildSection / stats` 便于调试。
- 脚本为单文件、无外部运行时依赖，兼容 Chromium 系浏览器 + Tampermonkey。
