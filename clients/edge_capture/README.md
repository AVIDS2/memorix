# 边缘事件记录与复盘

适用于 sensor v1 协议的 20 字节触发帧。独立客户端只读指定的兼容 USB 串口（303a:1001），不扫描其他串口，不发指令，不刷机，不驱动相机或执行器。端口打开时主机驱动仍可能改变控制线，需先确认设备允许串口监听。同一个串口同时只交给一个应用。

从独立安装包运行时，用命令 memorix-edge 替换下方的 python -B clients/edge_capture/capture.py。写入记忆时需同版本的 @memorix/runtime。

## 检查连接与状态变化

新版 USB 录制会标记断线后的有效窗口。一次完整断线、同一设备重连、重新预热、随后至少两个连续编号，且没有截断或同步后噪声，才能作为排查依据。使用 `inspect --memory` 或 `pull` 保存后，下一次同工位、同配置、同次启动的断线摘要可返回 `diagnostic.sourceId` 与检查建议。后续失败会使旧成功经验失效。没有精确时间范围时不猜测。旧档案维持原有回执。建议只涉及传输检查，不会下发硬件命令。

可选的 `visual.mjs` 接受视觉工程生成的分组指纹和计数。所有调用都必须指定设备、环境、检测器与特征版本的组合摘要。精确重复返回历史计数与复核标记，冲突只返回 `conflict`，近似命中只返回待核对的候选和来源。没有可靠候选时返回空值。原图留在视觉工程，指纹与历史记录仍应当作私有数据。见 [独立测试](../../scripts/edge-capture/test_visual.mjs) 和 [共享板长稳与重启恢复](../../scripts/edge-capture/README.md)。

可选的 `ordinal.py` 不依赖图像库。由视觉端将首尾帧分别缩为 32×32 灰度图，按行传入 `frame_bits`，再用 `window(first, last)` 组装 `o2:` 指纹。每帧包含 512 个局部明暗比较位和 512 个对比度标志位。单张图将同一指纹传两次。查询时 `sketches` 与 `groups` 一一对应。新旧指纹应使用不同的检测器版本摘要。旧版 64 位十六进制指纹仍可读取。不同版本的距离不可横向比较。近似提示不能代替当前检测，也不触发硬件动作。

### 状态命令

先运行一次只读检查。使用已验证主机指纹的 SSH 别名。远端需要已部署的 Memorix 采集器。此命令只请求状态，不打开串口或修改系统时间。默认使用非交互登录。手动检查需要密码的设备时，在 `--host station3` 后加 `--login`，由 SSH 提示输入或调用已有的 AskPass，命令行不接收密码。

```sh
memorix-edge status --host station3 --device station-3 --environment lab
memorix-edge status --local --device host --environment lab --memory ./station-memory
```

使用 `--local` 时读数来自运行命令的电脑。可选的 `--memory` 只在主机上写入状态变化，按设备、工位和本地或远程来源分开。内存库仅保留启动标记摘要、连接状态、时钟检查和剩余空间告警（低于 512 MiB）。温度与可用空间的原始读数随本次结果返回。相同状态不重复写入。请用固定设备名绑定同一实际设备。

连接失败或锁忙时返回 75，输出中不显示历史温度或空间。SSH 不可用也可能是认证失败。重启后需复查时钟基准。查看[共享板说明](../../scripts/edge-capture/README.md)。

## 快速开始

Python 3.10 以上。仅采集需要 pySerial。命令从仓库根目录执行。用空闲端口和新的文件名替换示例，记录目录需事先存在。下面以 Windows 为例。

```powershell
python -m pip install pyserial==3.5
python -B clients/edge_capture/capture.py capture ./logs/run01.db --port COM7 --device bench-01 --environment lab --profile trigger20 --seconds 60
python -B clients/edge_capture/capture.py inspect ./logs/run01.db --export ./logs/run01
```

Linux 使用实际的 USB 端口，如 `/dev/ttyACM0`。限 303a:1001，115200 8N1。默认采集 30 秒，单次最多 86400 秒。可指定 `--reconnects 5` 允许最多 5 次重连尝试。重连要求相同端口、USB 序列号和位置，缺少序列号或位置时需人工重新开一批。USB ID 只能识别接口类型，不证明具体芯片型号。

- `--device` 标识物理设备，`--environment` 标识工位，`--profile` 标识采集条件。只用小写英文、数字和中间的短横线。
- 用 `--firmware` 和 `--calibration` 声明核实过的版本。默认值均为 unknown。更换校准、固件或工位后创建新文件。协议没有启动 ID，因此记录中的 boot_id 为空，session 仅表示采集批次。发现重启迹象后另开一批。
- 仅保留 CRC 校验和车道范围通过的完整帧、异常计数与时间。噪声和损坏报文不保存原文。无网络依赖，无图像、车牌、串口序列号或用户对话。原始速度和距离字段是固件模拟值。

## 读懂记录

主机分别记录 UTC 和高分辨率单调时间，板端只有低 16 位毫秒计数。用相邻间隔的差比较两只时钟。不能通过此指标推算线路单向延迟。按 32 位模差识别序号回绕、缺口、重复、疑似重置或晚到。16 位时钟在短间隔内正常回绕时继续采集。主机超过三秒没有进展、连接变化或设备时钟不连续时重新同步。缺号后也需重新确认。先看到连续序号且主机间隔至少 100 ms 才输出 ready。此规则为当前约 700 ms 的模拟触发设计，不能证明每个事件都新鲜。

| 文件 | 用途 |
|---|---|
| summary.json | 全程计数、保留事件范围、批次、摘要指纹与间隔统计 |
| events.jsonl | 保留窗口的逐事件记录。只在同一批次和同一段内关联触发号 |
| incidents.json | 需复核的事件与前后三条上下文行号，行号从 1 开始 |
| packets.bin | 通过校验的二进制触发帧，含预热、重复和晚到。没有保留线路噪声和主机间隔 |
| triggers.txt | 通过同步门槛的十进制序号，每行一个，供离线文件回放。多段记录先按事件表分批 |

`--limit` 默认 4096 条事件，可设 8–16384。单文件 SQLite 主库上限 16 MiB，另需事务日志和文件系统空间。低于 64 MiB 剩余空间时停止写入。旧事件滚动淘汰，保留全程计数。每次读取后将本批事件和计数在同一事务提交。导出文件与多次新建的采集文件由操作者保管，不自动清除。存储约束不跨多个文件。异常中断后用 inspect 检查最后一次成功提交，open 表示仍在写入或未正常关闭。没有自动修复或伪造末帧。

## 可选的时间对齐检查

只在关闭并保留完整事件的批次使用。输出路径必须是新文件。只要时间线时可省略 `--frames`。

```powershell
python -B clients/edge_capture/capture.py inspect ./logs/run01.db --timeline ./logs/clock.json --frames ./logs/camera.jsonl
```

每行一份曝光索引。用本批次的 session、连接段 segment、触发序号 seq、该批内唯一的相机帧号 frame，以及与采集进程共享同一主机单调时钟的曝光时间 exposure_host_ns。时间用十进制字符串表示。示例中的数值需替换。

```json
{"session":"0123456789abcdef0123456789abcdef","segment":1,"seq":7934,"frame":1,"exposure_host_ns":"11464156647900"}
```

采集端不能从收到图像的时间反推曝光。无法确认同一时钟、没有独立触发引用或没有曝光数据时，只查看时间线。不要拿 UTC、板端 tick 或相机独立计数代替主机单调时间。输入限制为 4 MiB、32768 行，每行不超过 1024 个字符。

正式验收时为每行补充 `uncertainty_ns`，表示曝光时间相对于采集时钟的双向误差上界，单位为纳秒，必须是非负整数。应由相机或同步测量提供，未知时省略，不能拿 0 代替未知。旧索引仍可用于普通检查。只有整个误差区间都在接收触发后 0–100 ms 内，且接收时间未被多个包共用，才能配对。未配对的已同步事件可通过 `association.unpaired_lines` 定位。

```sh
memorix-edge inspect run01.db --timeline check.json --frames camera.jsonl --require-pairs
```

`--require-pairs` 要求至少一个就绪触发、就绪触发与输入帧一一对应、每帧声明误差上界。配对不完整时保留检查报告，返回非零，跳过本次导出和记忆写入。它只核验留存批次内的配对关系，不能证明外部相机报告的时间或误差准确。

- 时间线用过去最多 16 个样本的时钟偏移中位数预测当前接收时刻。残差包含主机调度与串口抖动，不能解释为单向传输时延。16 位时钟停滞或半圈歧义会打断同步。断连、坏帧和缺号后重新建立锚点，首帧不关联。自动重连要求串号与 USB 位置都已知且相同。
- 对约 700 ms 周期的台架，主机间隔仅接受 100–3000 ms，残差超过 50 ms 会重新建立锚点。仅接受在主机收到触发后 0–100 ms 内的曝光。这是保守的实验条件，不适合相机曝光早于主机收到通知的硬件触发系统。
- 同一帧号或同一触发被多次认领时全部拒绝。无编号猜测或按顺序配对。报告保存在本机，不随批次摘要进入记忆库。

## 可选输出

```powershell
python -m pip install mcap==1.7.0
python -B clients/edge_capture/capture.py inspect ./logs/run01.db --mcap ./logs/run01.mcap
python -B clients/edge_capture/capture.py inspect ./logs/run01.db --memory ./logs/edge-memory
```

MCAP 可独立使用。通道为 `/memorix/edge`，JSON 事件，纳秒时间字段编码为十进制字符串。v1 缺少独立发布时间，按 [MCAP 规范](https://mcap.dev/spec) 把 publish_time 设为 log_time。没有 ROS 消息头、坐标系变换或相机同步数据。

仅最后一条命令需要 Node 和已构建的 Memorix SDK。使用独立的本地数据目录，只把已关闭批次的摘要写进设备记忆。第二次写入同一份摘要返回原 ID。USB 与离线注入分开。相同设备、环境、配置、已知固件和校准下，返回最多三条较早入库的同类异常记录 ID，仅供复核。未知版本不跨批次推荐。原始采集数据库独立于 Memorix，SDK 不可用时不影响采集。

## 共享采集站

共享期间使用电脑时间基准 `station_time.py --anchor`，仅影响 Memorix。串口断开并耗尽重试后，采集命令报错退出，保留 `disconnected` 记录。Linux 板端可以在同一启动周期内将其作为中断证据交付。仍在写入的 `open` 批次不接管。电脑端安装运行时后可在恢复连接时分批拉取。

```sh
memorix-edge pull station3 --device station-3 --environment lab --memory ./station-memory --max-pages 4
```

默认 1 页，每页最多 8 份，最多请求 32 页。若 `may_have_more` 为真，可重新运行同一命令。另查 `unfinished_or_invalid`，未完成或无效的数据库仍留在设备端。详见[电脑校时、重试与恢复](../../scripts/edge-capture/README.md)。

板上负责串口和 SQLite，电脑通过 SSH 拉取已关闭批次的摘要并调用 SDK。板上不需要 Node、模型密钥或常驻网络服务。部署与验证步骤见仓库的 [采集站操作说明](../../scripts/edge-capture/README.md)。

板上共用串口时只从 `~/memorix` 运行 `sh current/scripts/edge-capture/station.sh capture`。该入口在打开设备前申请 `/tmp/memorix-station.lock`。退出码 75 表示锁忙。直接调用 capture.py 或第三方程序不会自动遵守这把锁。未经协调不要进行实采、正式压测、改时钟或重启。

## 设计参考与验证

- [Espressif pytest-embedded](https://docs.espressif.com/projects/pytest-embedded/en/latest/concepts/services.html) 将串口传输与芯片特定操作分开。这里仅需被动读取。
- [Memfault 日志](https://docs.memfault.com/docs/mcu/logging) 与 [重启原因](https://docs.memfault.com/docs/mcu/reboot-reason-tracking) 提供有限留存和区分重启依据的参考。
- [ROS 2 rosbag2](https://github.com/ros2/rosbag2) 的快照和消息丢失统计启发了滚动窗口。实际接入 ROS 2 前需保留静态变换和独立消息时间。
- [测试步骤](../../scripts/edge-capture/README.md) · [实测结果](../../docs/COMPONENTS.md#edge-trigger-capture) · [路线图](../../plan/08-physical-experience.md)
