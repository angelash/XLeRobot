# XLeRobot 升级记录与使用入口

2026-12-28 · 从[技术评估](TECH_REVIEW_20261228_ZH.md)的 `4fa0458` 实现基线推进至 `9928600`。适用当前双轮差速版、现有 Studio 8770 和串口所有者 8765。

## 现在能用到哪一步

工作端已经跑过插件构建、模拟总线、页面、采集导出、训练、模型读回、定位和仿真。车载笔记本最后一次交接为 12 月 7 日暂停。此次没有唤醒、连接车载机或 PICO，也没有发送实机指令。新页面与操作方式在同步到车端后可用。

| 入口 | 已实现的功能 | 仍需实物验证 |
|---|---|---|
| VR 遥控 | 近肩与腕点边界保持、双侧逐关节、追踪丢失回中、轮速变化时累计检查位移 | 左肩与右肘的持续跟随、头显佩戴、回正及换挡 |
| 控制中心 | 损坏映射提示、设备告警检查、供电复读、轮组优先停止、锁等待及停止回执 | 行驶中断流的停止时延、滑行距离与独立停机能力 |
| 示范与验证 `#demos` | 录制三路图像、双臂状态和目标，逐帧回看、结果复核、用途划分、几何计算 | 真实采样率、标定、连续动作覆盖 |
| 快速抓取 `#grasp` | 选择已采用的同分辨率左腕内参、候选参数与实际值对照、分阶段失败、侧视复核 | 固定版本多场次抓放及新摆位成功率 |
| 工作端实验 | LeRobot v3、MCAP、ACT、SmolVLA、SAM 2.1、Ruckig、差速 MuJoCo、AprilTag 与轮估回放 | 真机训练数据、GPU 吞吐、标定后的模型偏差和迁移收益 |

## 控制与停机

握把接合后零输入直接保持原关节角。对可达边缘的非零输入限制新增位移。数学网格原有 20,407 组正前伸姿态在两端同时通过零输入和邻域检查。失去手柄追踪时抑制对应连续输入，回中后再操作。短按 X 切换逐关节模式，短按 A 选关节，使用同侧握把和摇杆调整。两手同时握住时暂停，松开并回中后再选。长按 X 或 A 的单侧回正沿用原交互。

`GET /api/owner-health` 由原 8765 提供，在 Studio 网关同路径只读访问。检查 `owner_alive`、`sample_sequence`、`sample_age_ms` 和 `telemetry_fresh`。网页控制状态含锁等待和上次停止耗时。硬件扫描在电机之间检查租约，写目标前再次核对时限。串口阻塞与实际制动仍需单独验证。

底盘请求在原台账先预留。确定未尝试写轮速的失败撤销预留。写入结果未知时保留 `pending_leg`，依据同一会话与步骤的事件和原始轮位复核。旧停机锁、右肩物理 hold 和自主任务暂停仍按原规则处理。

## 采一段可以复查的示范

1. 在 Studio 的“示范与验证”填写任务、录制上限和频率。开始后进入既有手动控制入口，录制器等待手动接管与三路新帧。硬件控制与示范录制各自有停止入口。
2. 8765 在同一串口锁内取得同轮寄存器读数，记录 12 维当前关节位置和设备目标，按逻辑左、右各 1 至 6 轴排序。原始输入和已写目标另存事件。图像时间使用车端收到 JPEG 的单调时钟，不能推断硬件曝光同步。
3. 后台有界队列负责写盘。丢帧、关节异常、录制断点、会话更换和标定变化留下原因。页面分别显示采集拥有者发布速率、实际节拍与每帧年龄。旧 `sync.py` 探测器使用 `timing_ok` 说明时序。
4. 在三路回看中检查编码器、设备目标和物体。按同一次布置填写场次，标记最后阶段、程序原判、独立实物结论及依据。完整成功要求确认离桌、持续持有、落点及撤爪。失败和未知可导出 MCAP 做诊断。
5. 复核通过的演示按独立场次分为训练、验证和测试。导出时复核样本摘要、图像摘要、事件和动作来源，并逐图逐轴回读新数据集。跨划分同场次、重复整段和不兼容标定会阻止导出。训练只读取训练集，调参时用验证集，测试集留作最终独立评价。

默认数据目录为 `fabrication/assembly/debug_console/platform-data/demos`。如果设置了 `XLEROBOT_PLATFORM_DATA`，两个进程应使用同一个数据根。现场图像、配置、权重和模型输出仅保存在私有目录。

## 工作端命令

在仓库根目录使用独立 Python 3.13 环境，依赖见 [requirements-research.txt](../../deployment/demos/requirements-research.txt)。下例的 `$research` 指向本次本机已准备的解释器。`$takes` 指向已取回工作端的演示目录，`$trainId` 和 `$valId` 使用不同场次的真实编号。每次输出使用新的路径。

```powershell
$work = '.local-deploy/implementation-20261228'
$research = Join-Path $work '.venv-research/Scripts/python.exe'
$takes = 'fabrication/assembly/debug_console/platform-data/demos'
& $research -m deployment.demos.dataset mcap $takes "$work/episode.mcap" $trainId
& $research -m deployment.demos.dataset v3 $takes "$work/real-v3" $trainId $valId
& $research -m deployment.demos.policy "$work/real-v3" "$work/act-run" --steps 100 --batch 2 --chunk 8
& $research -m deployment.demos.policy "$work/real-v3" "$work/act-eval" --checkpoint "$work/act-run/candidate"
& $research -m deployment.demos.policy "$work/real-v3" "$work/smol-run" --model smolvla --base-weights "$work/weights/smolvla_base" --processor "$work/weights/SmolVLM2-500M-Video-Instruct" --batch 1 --chunk 4 --steps 1
& $research -m deployment.demos.trajectory "$takes/$trainId" --acceleration 900 --jerk 2400
```

示例训练次数和 Ruckig 加速度、加加速度只用于离线对照。两种策略都按明确的 12 轴顺序、`(raw - 2048) / 2048` 和原相机编号处理。每个候选目录包含配套 `transform.json`，回放用同一工具加载。若更换镜头或标定，另建数据批次。`status.json` 包括误差、保持当前位置基线、越界块、推理时间和已过期或跨段的预测块。`predictions.jsonl` 支持按帧复查。没有从候选模型到电机写入的接口。

### 离线视觉、几何和双轮仿真

```powershell
& $research -m deployment.grasp.mask_review "$work/input.png" "$work/mask-review" --box 124 100 311 263 --weights "$work/weights/sam2.1-hiera-tiny" --fingers "$work/fingers.png" --truth "$work/truth.png"
& $research -m simulation.mujoco.differential --left 800 --right 800 --seconds 2 --obstacle low --output "$work/low.json"
& $research -m simulation.mujoco.differential --left -450 --right 450 --seconds 2 --output "$work/turn.json"
& $research -m deployment.fieldmap.replay "$work/measurements.json"
```

第一行复用工作端合成遮挡图。对外部已授权的模型，可用 `--mask` 读取同分辨率二值掩膜来比较夹指排除和目标交并比。两轮速度的仿真输入采用归一化向前为正的符号。`--gap-at` 可模拟指令中断，`--calibration` 可读取 `wheel_fit` 输出。仿真使用继承的双臂结构、双驱动轮、被动低摩擦支撑、双轴头部和近似车体，具体质量、接触、万向轮、装配尺寸及真实电机偏差仍需标定。

在“示范与验证”下方加载实验 JSON。策略或仿真报告在页面本地查看。需计算时点击“在 Studio 复算”，接口为 `POST /api/platform/fieldmap/metric/replay`。`experiment` 可取以下值，完整输入例子见[几何回归](../../deployment/fieldmap/test_replay.py)。

- `visibility` 使用 `height_m`、`tilt_deg`、`vertical_fov_deg` 估计镜头投影到最近可见地面的距离。
- `wheel_fit` 每项有独立 `trial`、`split`、`left_ticks`、`right_ticks`、`distance_m`、`yaw_deg`。分组为 `fit` 和 `validation`。输入先解回绕并统一前进符号。用外部真值拟合左右有效半径和轮距，再按留出数据计算直线和转角残差。
- `hand_eye` 接收米制的 `base_from_gripper` 和 `camera_from_board` 4×4 矩阵，至少 10 组拟合姿态和 1 组不同的验证姿态。输出 `gripper_from_camera` 及固定标定板的留出平移残差。
- `navigation` 使用同一时期的已知标记位姿、相机外参、双轮增量及带时间戳的射线。命令行允许从同目录的 `tag_image`、`image_stamp_s`、`tag_id`、`tag_size_m` 与 `intrinsics` 计算 AprilTag 36h11 观测。网页只接收已解算的标记观测。过期、跳变、换时期或丢序时拒绝继续拼图。
- `stopping` 用给定速度的实测延迟和滑行距离，对低处、车体及上层三层覆盖做停止或减速回放。未知区域单独报告。所有输出均为诊断或候选。

## 实验记录

| 试验 | 结果与边界 |
|---|---|
| Windows 插件 | 五个 wheel 在 LeRobot 0.4.4 和 0.7.1 下构建或导入、注册，三种底盘的假总线限幅、整数、字典、缺失项和重试参数通过。ManiSkill 变更做过源码检查，未启动完整场景。 |
| 三路导出 | 独立研究环境内 3 段合成示范、60 组状态与目标、180 张图像逐项读回。单段 MCAP 含 20 组状态、60 帧相机、38 条输入与写入事件及 1 条元数据。 |
| 单步 ACT | 独立合成验证集 20 帧，目标平均绝对误差 624.02 计数，保持位置基线 2.00。CPU 回放推理 P95 约 94.6 毫秒。 |
| 单步 SmolVLA | 同一合成验证集 20 帧，误差 1001.28 计数。20 块均含越界预测，全部过期或跨段。CPU 回放推理 P95 约 37.9 秒。 |
| SAM 2.1 Tiny | 实际权重处理一张合成遮挡图，掩膜 IoU 约 0.9969，CPU 单次约 4.66 秒。真实充电头、运动模糊和遮挡条件待测。 |
| 双轮 MuJoCo | 3.3.0 和 4.2.0 下均执行静止、直行、原地转弯、低障碍、上层障碍和输入中断。2 秒直行分别约 0.1514 与 0.1515 米，转向约 35.32° 与 35.44°。两版均记录到底托和车体接触。 |

两种模型仅用 1 段 20 帧合成样本训练 1 步，另 1 段 20 帧用于验证，图像 48×64、动作块长 4。仅核验本地训练、保存、重载及拒绝低质量候选的流程。两者均未达到采用条件。TorchCodec 缺少可加载的 FFmpeg 库，默认解码器回退 PyAV，本次数据集采用逐图存储。

本次权重来源为 [SAM 2.1 Tiny](https://huggingface.co/facebook/sam2.1-hiera-tiny/tree/de431c4043854a71d8101e17995dfe596bf101a5)、[SmolVLA Base](https://huggingface.co/lerobot/smolvla_base/tree/5e8d12a6e2975b0e5e5fce7c8caf47c371d257b6) 和 [SmolVLM2 处理器](https://huggingface.co/HuggingFaceTB/SmolVLM2-500M-Video-Instruct/tree/4cde9d208e19519c36917aa170fffc7e381aa0ad)。SAM 3.1 权重需模型提供方授权。LingBot-VLA、OpenPI、RTAB-Map 和 Nav2 仍属条件性选型，当前没有这些模型或后端的实机运行证据。

## 下一次获准恢复时

先读取休眠和交接回执，核对 16 颗设备、锁存、当前接管、近轮视野、停车状态与运行版本。按原文件摘要比对同步规则和源码，先跑车载离线回归。随后按控制规范的适用范围进行无运动采样、方向与关节跟随诊断，保留左肩和右肘历史失败。下一项物理验收是一次有连续画面、实际控制目标、编码器反馈与独立侧视结果的单臂抓放。定位、近地净空和停车通过验证后再验短路线。
