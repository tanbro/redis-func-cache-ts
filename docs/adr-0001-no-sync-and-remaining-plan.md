# ADR-0001：不提供同步缓存接口，及剩余开发计划

日期：2026-12-16
状态：已接受
基线：Python 参考实现与 `docs/port-design.md`（第一版范围）。

## 决定一：TS 端不提供同步缓存接口（永久，不再作为"推迟项"）

Python 版有同步/异步两套接口（`exec`/`wrapper` 与 `aexec`/`awrapper`），并有同步适配器
分派。TS 版**永远只提供异步接口**，`wrap` 一律返回 `Promise<Awaited<R>>`。

理由：

1. **没有可适配的同步客户端**。Python 支持同步是因为 redis-py/valkey-py 是同步优先的库；
   JS 生态的主流 Redis 客户端（node-redis、ioredis、valkey-glide）命令面全部是 Promise
   接口。同步适配器没有真实的客户端可包。
2. **同步 IO 阻塞事件循环**。Node/Bun 是单线程事件循环，同步网络调用会阻塞整个进程，
   在 JS 里是反模式；Python 的同步调用阻塞的只是调用线程，二者运行模型不同。
3. **用户侧无痛点**。JS/TS 项目从第一天起就是 async/await 风格，Node ≥ 22.18 支持
   顶层 `await`，不存在"不方便 await"的场景。
4. **对等的部分已对齐**：`wrap` 接受同步的 *被缓存函数* 并返回 `Promise<Awaited<R>>`，
   同步用户函数可以照常被缓存。

因此原第一版范围里的"同步接口和同步适配器"从推迟项改为明确的否决项。Handler 的同步钩子
变体（Python 的 `before_serialize` 等四个非 async 钩子）同理不需要——TS 已实现的 4 个
await 钩子即完整覆盖。

> 2026-12-16 更新：第 1 项（Stats + 运行模式）与第 2 项（额外客户端适配器）已实现。第 2 项落地时
> 额外加入了 Bun 内置 Redis 客户端，并给适配器契约加了 `binarySafe` 标记，细节见
> `port-design.md` 的"客户端适配器"一节。
>
> Item 3 is implemented with lazy resolution on
> the next wrapped call that uses the cache default. The getter returns the last resolved instance.

## 决定二：剩余差距的认定与开发顺序

对照 Python 版逐项盘点后，剩余待办按优先级：

1. **Stats 统计 + 运行模式系统（一对实现）**
   Python 通过 `ContextVar` 提供 `get_mode` / `set_mode` / `reset_mode` / `mode_context` /
   `no_cache()` / `read_only()`，并在 `Stats`（`count/hit/miss/read/exec/err`）里累计
   每次调用的走向。TS 的等价机制是 `node:async_hooks` 的 `AsyncLocalStorage`：
   `mode_context` 对应 `als.run()`，`no_cache()` / `read_only()` 是其便捷包装。两者共用
   同一个上下文载体，故作为一个工作包实现。统计在异步链路里经由 `AsyncLocalStorage`
   自动传播，不需要显式传参。

2. **额外客户端适配器家族**
   Python 支持 redis-py、valkey-py、glide 三家族；TS 目前只有 node-redis。候选：
   - **ioredis**：存量用户多，命令面与 node-redis 不同（小写下划线方法名、集群与普通
     客户端同一包），需要独立的 family probe 与适配器。
   - **valkey-glide**（JS 绑定）：Python 版已支持，对齐价值高；命令面差异较大，
     需要独立适配器。
   两者都遵循现有 family registry 模式：动态 `import()` 探测、可选 peerDependency、
   `family` 显式参数可跳过探测。

3. **`cache.serializer` 可写属性**
   Python 的 `serializer` 是 setter，运行时可传入名字或 pair 切换。TS 目前实例字段
   只接受已解析的 Serializer 实例。补齐：setter 接受 `SerializerSelection`，传名字时
   异步解析（返回 `Promise` 或在下次调用时解析，实现时定）。工作量最小，优先级最低。

## 非目标（明确不做）

- **pickle 家族及任何跨语言共享缓存条目的编码协议**：TS 端独立命名空间，不读也不写
  Python 端条目（沿用 `port-design.md` 的决定）。
- **kwargs 语义**：Python 包装器天然支持 `**kwargs` 进指纹；TS 按位置参数处理，对象
  参数靠 `excludes` 或自定义 Hasher。这是语言差异，由文档说明，不属于待办。
- **同步接口**：见决定一。

## 影响

- `README.md` 与 `docs/port-design.md` 中"同步接口推迟"的措辞改为本决定的口径。
- `package.json` 的可选 peerDependencies 随第 2 项扩展（`ioredis`、`@valkey/valkey-glide`）。
