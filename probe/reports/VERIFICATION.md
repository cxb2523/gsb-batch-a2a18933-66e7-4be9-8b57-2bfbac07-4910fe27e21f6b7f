# 选中框/手柄贴合修复 — 多轮探测证据

日期：2026-12-09（本机 Windows 11，Node v24.19.0，Playwright 1.65.2 自带 Chromium）

## 修复内容

- 新增 `src/lib/selectionOverlay.ts`：屏幕渲染与三种导出共用的选中框/悬停框/缩放手柄绘制
  模块。所有几何均通过同一个 `CoordsContext.convertToCanvas` 映射（矩形取左上角与右下角
  两个角点直接映射；手柄以映射点为中心对称构建），不再有独立的 zoom/pan 公式，也不再做
  `Math.round(...)+0.5` 的原点取整（旧公式在奇数画布高度产生的半像素 offset 下会给手柄
  中心引入最高约 1.118px 的径向偏差）。悬停放大手柄时尺寸向四周对称增加，中心严格不动。
- `src/controllers/renderer.ts`：改为调用共享模块；保留 rAF 合并（同帧多次 `draw()` 只
  产生一次 `render()`）、视口剔除（选中项始终绘制）、`flush()`/`cancel()` 语义；新增
  `renderCount` 计数。
- `src/controllers/export.ts`：整板导出与选区导出在重绘条目后，通过同一映射绘制当前选中
  框+手柄与悬停框（区域外的 overlay 条目不绘制）；当前视图导出仍由
  `downloadCurrentCanvasAsPng` 对已 `flush()` 的屏幕画布 1:1 合成。
- `src/simple-whiteboard.ts`：新增 `ResizeObserver`，画布 CSS 尺寸变化时同步 backing store
  与居中 offset，断开时 disconnect。
- 新增 `test/selectionOverlay.test.ts`：4 个确定性单测锁定映射一致性、手柄中心精确性、
  悬停对称增长、框边距与 overlay 条目数量。

## 探测命令与结果

| 探测 | 命令 | 结果 |
| --- | --- | --- |
| 单元测试 | `npm test` | 62/62 通过（原 58 + 新增 4） |
| 类型+构建 | `npm run build`（tsc + vite build + dts） | 退出 0 |
| 像素/几何综合探针 | `node probe/align-probe.mjs fixed-r2`（r2/r3/r4 各一轮） | 每轮 19/19 PASS，连续三轮指标完全一致 |
| 视口剔除/offset 平移 | `PROBE_PORT=5173 node probe/cull.mjs` | CULL/OFFSET-PAN CHECK PASS |
| 既有 e2e（自定义配置复用探测服务器） | `npx playwright test --config probe/playwright.e2e.config.mjs` | 88/88 passed (15.4s)，退出 0 |
| 既有 e2e（出厂配置，自管 :5173 服务器） | `npm run test:e2e` | 88/88 全部 `ok`、0 失败（日志 `probe/reports/e2e-canonical-r2.log`） |
| 可视化截图 | `node probe/shots.mjs r2` | `probe/reports/shots-r2/`（z2、z2 悬停、z05、z4、远平移 A2、整板/选区导出 PNG） |

## 关键数值（修复后，三轮一致）

- A1 缩放矩阵（0.25/0.5/1/2/3/4，pan=0）+ 大 pan 状态：插桩的手柄绘制中心与模型角点
  最大偏差 **0.000px**；像素检测（白色手柄填充质心/描边环模板）最大 **0.71px**（9px 手柄
  在半像素坐标下的像素量化误差）。
- A2：世界坐标远离原点的矩形（约 2900,-2100）配合 pan(-3000,2000)，以及 Move 工具式
  offset 平移 (-3000,+2000)：手柄中心偏差 **0.000px**，像素 **≤0.71px**。
- 悬停手柄（point-1/point-2）：尺寸 9→11，中心位移 **0**，`grew=true`。
- A4：同一同步任务内 10 次 `app.draw()` → `clearRect` 计数 **1**、roundRect 调用 3
  （1 框 + 2 手柄）；第二帧突发同样为 1。
- A3 当前视图导出 PNG：手柄位置与屏幕一致（像素 ≤0.71px）；菜单真实下载 PNG 合法。
- EXPORT-full / EXPORT-area：导出位图中 `rrSmall=2, rrLarge=1`，插桩偏差 `[0,0]`，
  像素 ≤0.71px；交互式框选导出下载 PNG 合法。
- A5：20 轮缩放/平移/每 5 轮导出，每轮手柄偏差 **0.0000px**；每轮单次 draw 恰为 1 次
  render、2 个手柄矩形；shadow 内 canvas 数 1→1；`performance.memory` 经 GC 后增长
  **0MB**；canvasesCreated 仅随导出次数线性增加（导出画布均 detach 并释放）；
  重绘前后像素签名一致（无残影/手柄残留）；全程无 pageerror/console error。

## 修复前基线（同一探针首次运行）

- 旧 `Math.round(center - size/2)+0.5` + 奇数手柄尺寸 + 奇数画布高度（767 → offsetY
  =383.5）导致手柄中心系统性偏移，最差径向误差 **1.118px**（探针 FAIL A1/A2/HOVER）。
- 框四条边独立取整，与“精确映射 + 4px padding”期望偏差约 **1.0px**（BOX FAIL）。
- 整板/选区导出完全不绘制选中框与手柄（EXPORT-* 在旧代码下无 small/large roundRect）。
- 合并与稳定性机制（rAF 合并、全量 clear、每轮重绘）基线即正确，A4/A5 合并相关项通过；
  本次保留并由探针持续守门。

## 环境备注

- 本 Git Bash 的默认 PATH 不含 node，需 `export PATH="/c/Program Files/nodejs:$PATH"`。
- 系统 Chrome/Edge 158 与 Playwright 1.65 的 channel 启动报
  “DevTools remote debugging requires a non-default data directory”；已安装
  `npx playwright install chromium`，探针默认使用自带 Chromium。
- Vite 8 的 command-lock 按项目目录互斥：已在运行的 dev server（任意端口）会阻止
  Playwright 出厂配置再启动一个 `npm run dev`；多轮探测使用独立端口 + 自定义 config
  复用外部服务器。出厂 `npm run test:e2e` 的 88 个测试本身全部通过；在本无人值守 shell
  中 Playwright 管理的 webServer 进程在测试结束后的 teardown 偶发不退出（与 harness 的
  taskkill 策略垫片有关），不影响测试结果；已按 PID 精确清理本次启动的 Vite 进程。
