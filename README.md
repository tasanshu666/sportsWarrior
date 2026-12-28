# sportsWarrior · 亲子双人动作协作冒险

平板横屏显示 + 两台手机作动作传感器（IMU）的亲子双人动作 RPG 健身 Demo：成人是**战士**、儿童是**祭祀**，双方通过身体动作释放技能、运动量对等，共同刷怪升级、掉装、挑战 Boss。

## 启动

```bash
node demo/server.js
```

- 平板战斗画面：`http://<主机IP>:8080/host.html`
- 战士手机：`http://<主机IP>:8080/player.html?role=adult`
- 祭祀手机：`http://<主机IP>:8080/player.html?role=child`
- 入口说明页：`http://<主机IP>:8080/index.html`

三台设备须在同一 Wi-Fi。平板只显示与低频确认，动作输入走两台手机的 `DeviceMotionEvent`。服务端为 Node 零依赖本地权威状态机 + SSE 推送，不做帧同步。

## 文档

| 文件 | 内容 |
|---|---|
| `docs/产品设计文档.md` | 设计基线、核心循环、机制规格、技术路径、验收与进度 |
| `docs/数值调优表.csv` | 全部可调数值与 `[PLACEHOLDER]` 验证路径 |
| `docs/美术规范.md` | 明亮童话森林风格、朝向、体型比例、HUD 挂点与素材一致性 |
| `docs/开发日志.md` | 各阶段完成内容与自检结果 |
| `docs/bug记录表.md` | 已修复 bug 与已知限制 |

## 纪律

- AI 负责构建与代码侧自检；画面与真机效果由用户验收。
- 每完成一个阶段先同步文档，再与代码一并提交推送。
- **未经明确指令不执行 Android APK 打包**；目标技术路径为纯 HTML → WebView/Capacitor 打 APK，不上 Flutter。
