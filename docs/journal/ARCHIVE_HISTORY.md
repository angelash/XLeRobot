# 归档批次与更新记录

旧原始快照和ZIP不覆盖；公开日志随新证据累计更新。每批有独立截止和验证回执。

## 20261103

- 对话截止：2026-11-03 14:46（北京时间）。
- 12 条会话、1,186 条用户/助手消息，其中用户 150 条；124 个自身回合。
- 15 个日期，9 天有记录。
- E盘：`E:/ColdArchive/2026-11-03/XLeRobot-conversations-20261103.zip`。
- G盘：`G:/RobotBackups/2026-11-03/XLeRobot-conversations-20261103.zip`。
- [验证回执](receipts/2026-11-03.md)。
- ZIP：215,752,651 字节，956 个有效载荷文件；SHA-256 `45b06d25debed9fa1230d6904504dbacf42c980f0db7a450add866082a4e8ac2`。

## 20261105

- 对话截止：2026-11-05 10:12（北京时间）。
- 12 条会话、1,423 条用户/助手消息，其中用户 171 条；141 个自身回合。
- 17 个日期，11 天有记录。
- E盘：`E:/ColdArchive/2026-11-05/XLeRobot-conversations-20261105.zip`。
- G盘：`G:/RobotBackups/2026-11-05/XLeRobot-conversations-20261105.zip`。
- [验证回执](BACKUP_RECEIPT.md)。
- ZIP：447,910,230 字节，6574 个有效载荷文件；SHA-256 `102cde704888c76e8ee03e280099d33f9b209b67330df3bd22006db6d03f441d`。

## 本次增加了什么

- 新增 21 条用户消息和 237 条用户/助手消息；两条会话有变化。
- 11月3日补齐快速抓取部署、工作站本地识别接班和移动方向纠正，保留此前仅完成离线验证的历史阶段。
- 新增11月4日分组抓放、衬垫变化、固定批次失败和感知反例。
- 新增11月5日局部本地补偿、模型候选与仍在进行的午前训练。
- 离线页统计、截止时间与经验数量改为从数据生成，继续追加时不再沿用首批数字。

## 20261229  ·  Studio 改版前的空间地图与项目历史

按用户要求保留过往工作，另建改版前快照，基线 `58e1501f8aa35eca8f31f8b107a242d6baafc86b`。11 月 3 日和 5 日两批原对话包继续留在原位，E、G 四个包的 SHA-256 与原回执匹配。

- [E 盘核查页](/E:/ColdArchive/2026-12-29/XLeRobot-58e1501/index.html) 与 [G 盘核查页](/G:/RobotBackups/2026-12-29/XLeRobot-58e1501/index.html) 均可离线独立使用。G 在另一块物理硬盘。保留整个目录结构。
- “空间地图”可查 1 份主图和 49 份历史快照、28 个环视图集、3 份三维表面、26 份 AR 分卷以及历史运行时间轴。“历史资料”可检索 108 篇文档，查看上版样稿、17 页原报告和三段录像。“备份清单”可按名称和日期找压缩包与成员清单。
- 每处 3,690 个文件，13,580,583,195 字节。其中 63 个压缩包合计 11,770,696,245 字节，含 139,406 个文件条目，跨版本重复计数。包和逐文件清单已经两处读回。`SHA256SUMS.txt` 的 SHA-256 均为 `1d79c920c39ce3c681cdf2b52b8e9ac903fa9ef784ba5a406af53b948944d03c`。
- `VERIFY.json` 是本批总回执，`receipt.json` 是首批 40 个工作端包的阶段回执。`README.txt` 说明如何向独立目录解压和复验。旧档案不参与当前控制。两份 Git 档案都已单独试解压并通过 `git fsck --full`，范围为本地可读的 304 个提交。
- 车端资料为分目录、分时只读快照，两库使用 SQLite 在线备份，另取 18 个日期的试验记录。工作端筛选本项目已有证据，排除虚拟环境、工具缓存和认证材料等。车端筛选排除 53 项，旧 `recordings`、`poses`、`experiments` 目录在本次查询位置缺席。109 次早期地图图像引用缺少原始哈希，保留本批读取摘要。范围与复核路径见[增订版方案](../autonomy/STUDIO_REDESIGN_20261229_ZH.md)。

## 20270102 车载 Studio 2.0 实测

以 12 月 29 日备份为基线，另存本批新增资料。每处 4 个文件、37,357,131 字节。`verification.json` 的 SHA-256 均为 `e7934848887097c9ef2e17ebe8601e81da18feacf0fcb0de7499a14e9be67b2f`。两个位置均按文件摘要与压缩包内部 44 项清单读回。

- [E 盘核验回执](/E:/ColdArchive/2027-01-02/XLeRobot-Studio/verification.json) · [G 盘核验回执](/G:/RobotBackups/2027-01-02/XLeRobot-Studio/verification.json)
- [三路实机头部诊断](/E:/ColdArchive/2027-01-02/XLeRobot-Studio/01-Head-Check-20270102.mp4) · [车载网页实录](/E:/ColdArchive/2027-01-02/XLeRobot-Studio/02-Studio-8770-20270102.mp4)
- 同目录 `evidence-20270102.zip` 保存原始诊断、对应 Studio 两段录制、逐拍回读、浏览器取证和版本回执。第一段含右夹爪单次电压异常导致的中断。第二段为重新检查后的独立回调。两段之间的检查时间已剪去。地图与三维为旧记录回看。

## 20270102 自主启动与驻点建图

本批在两处独立目录各保存 5 个文件、10,834,288 字节。两份 `verification.json` 的 SHA-256 均为 `179b953071420925522114a885729f5a878560960e0b13f5db402cbc2a10dfbc`。双盘逐文件核验，并读回 `evidence-20270102-stationary.zip` 内部 38 项、嵌套的原始采集 121 项、观察图 7 项、软件回放 1 项和网页增量 3 项。

- [E 盘核验回执](/E:/ColdArchive/2027-01-02/XLeRobot-StationaryMap-01/verification.json) · [G 盘核验回执](/G:/RobotBackups/2027-01-02/XLeRobot-StationaryMap-01/verification.json)
- [现场三路照片和 Studio 录屏](/E:/ColdArchive/2027-01-02/XLeRobot-StationaryMap-01/01-stationary-20270102.mp4) · [驻点图与照片标注](/E:/ColdArchive/2027-01-02/XLeRobot-StationaryMap-01/station-map-20270102.png)
- [合成办公室规划回放](/E:/ColdArchive/2027-01-02/XLeRobot-StationaryMap-01/02-synthetic-replay-20270102.mp4) 使用车载隔离演算结果。现场自主启动被原停止锁拒绝，实际行驶与转向均为 0 次。

## 20270102 停车观察恢复与新旧照片对照

车端驻点观察 `3f6c79b8eab34608989dd97b4c08e096`。每处 4 个文件、5,801,362 字节，核验 `recovery-20270102-evidence.zip` 内 72 项和嵌套包。两份 `verification.json` 的 SHA-256 为 `5656c54395d28b276fcbdeb0bdafcd2873bc8d160e15e59d09f6e81b84a54726`。

- [E 盘回执](/E:/ColdArchive/2027-01-02/XLeRobot-Recovery-01/verification.json) · [G 盘回执](/G:/RobotBackups/2027-01-02/XLeRobot-Recovery-01/verification.json)
- [车端状态及地图对照录屏](/E:/ColdArchive/2027-01-02/XLeRobot-Recovery-01/station-recovery-20270102.mp4) · [同一驻点的两时段照片入口](/E:/ColdArchive/2027-01-02/XLeRobot-Recovery-01/station-comparison-20270102.png)
- `fresh-views.zip` 含 9 张实拍、原结果和车端图像对照记录。原运动锁保留，摄像机复核没有产生底盘行驶。
