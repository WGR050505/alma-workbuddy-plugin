# 第三方声明

本插件随包分发了下列项目的构建产物。

## dsh-connect-workbuddy

- 来源：<https://github.com/dingminhua/dsh-connect-workbuddy>
- 版本：5.43.11
- 许可：MIT，Copyright (c) 2026 LaoDing
- 随包文件：`vendor/dsh-connect-workbuddy/`（`lib/index.js`、`lib/host-heartbeat-*.js`、`LICENSE`、`package.json`、`THIRD_PARTY_NOTICES.md`）
- 说明：构建产物原样分发，未修改其代码。插件在加载时只改写 import 语句（见 `engine.ts`）。

其许可证全文见 `vendor/dsh-connect-workbuddy/LICENSE`；其自身依赖的第三方声明见 `vendor/dsh-connect-workbuddy/THIRD_PARTY_NOTICES.md`。

## 扫码登录与账号导入导出

`oauth.ts` 和 `transfer.ts` 是同一项目同一版本的源码文件（MIT，Copyright (c) 2026 LaoDing）。改动只有一处：把对引擎内部模块的三处引用换成了文件内的等价实现，逻辑未改。

## @deepseek-ai/schemastery

- 来源：DeepSeek Harness 项目的依赖
- 许可：MIT
- 说明：未随包分发。加载引擎时用一个占位模块代替（见 `engine.ts`），插件不使用它的功能。
