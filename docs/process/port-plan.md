# 移植开发计划

设计结论见 [port-design.md](../port-design.md)。本文把编码工作按阶段拆开，每个阶段的终点对应设计文档验收清单的一步，阶段结束前要跑的检查写在最后。

当前进度：阶段一至阶段四已完成；阶段五的策略和脚本（LFU、FIFO、FIFO-T、LRU-T、LRU-TR、MRU、RR、GDSF、Hyperbolic 及其选项）已完成，默认策略已切到 `lruTPolicy`。处理器扩展、可选序列化器、额外客户端适配器、同步接口和类方法装饰器按设计文档仍不在第一版范围内。

## 阶段一：纯逻辑模块（不连 Redis）

先把不需要 Redis、可以单独单测的部分做对，同时用测试把公共约定钉住。

- `src/constants.ts`、`src/exceptions.ts`：照搬默认值（`maxsize` 1024、`ttl` 3600、`prefix` "func-cache:"、指纹缓存上限）和 `BaseCacheError`、`CacheMissError`。
- `src/serializers.ts`：结果 Serializer 接口 `{ serialize(value): string | Uint8Array; deserialize(data: Uint8Array): unknown }`，默认 JSON 序列化器用 `TextEncoder`/`TextDecoder`；序列化、反序列化错误直接抛出。
- `src/hashing.ts`、`src/fingerprint.ts`：默认参数编码直接用 JSON，不做特殊区分；`excludes` 按路径数组实现（`[[1]]`、`[[0, "session"]]`），沿路径浅拷贝，原参数不动，路径不存在就跳过，路径格式在包装时校验；哈希指纹是“名称 + 过滤后的参数编码”，不使用运行时源码；默认 JSON + SHA-256 十六进制，另提供可配置算法和摘要编码的 `JsonHasher`。顺手改掉 `src/hashing.ts` 注释里“bytecode 属于默认指纹”的旧说法。单元测试覆盖设计文档里列出的 JSON 编码边界、路径排除和各种不会导致错误命中的场景。
- `src/keying.ts`：Keying 基类、`SingleKeying`（键基 `prefix + key`，同一 cache 下所有名称共用一对键）和键生命周期操作接口；校验 `* ? [ ] \ { }` 禁用字符。
- `src/scripts.ts` 和 `src/lua/`：移植 get/put 参数构造和 Scripts 基类，先只做 LRU 和 vacuum 三个脚本。Lua 文本做成普通 TS 模块导出字符串，每个脚本只保留一份可编辑源。加协议测试把 put 参数顺序钉住（`ext_args` 在 `ARGV[7]`，保留选项 JSON 在最后）。注意 Node 原生类型剥离的限制：不用 enum、namespace，相对导入带 `.ts` 扩展名。

## 阶段二：适配器和 Policy 核心

- `src/adapters/index.ts`：定义适配器接口和工厂，核心不依赖具体客户端。
- `src/adapters/node-redis.ts`（子路径导出 `redis-func-cache/adapters/node-redis`）：`createNodeRedisAdapter(client)`。先写最小验证脚本在 Bun 和 Node 22.18 上确认 `EVALSHA`、二进制回复、SCAN、集群的数据形态，再定 `redis` 开发依赖和最旧验证版本（`redis` 声明为可选 peerDependency）。适配器用 `EVALSHA` 并在 `NOSCRIPT` 时改用 `EVAL` 重试；不主动连接客户端；值回复归一化为 `Uint8Array`；客户端错误原样抛出。
- `src/policies/index.ts`：实现 `Policy(keying, hasher, scripts)` 的 `locate`、get/put、`getSize`、`purge`/`vacuum`（先只支持单键对）；导出共享预设 `lruPolicy`。Policy 保持无状态，`prefix` 和 `name` 都按每次调用传入。
- 验证：用假适配器做单元测试；真实服务器测试只针对适配器和单键对 get/put。

## 阶段三：Cache 入口与第一步验收

- `src/cache.ts`：`new FuncCache({ adapter, prefix, maxsize, ttl, updateTtl, policy, serializer, ignoreBackendErrors })`，默认值见设计文档，字段实例上可读可改、每次调用读当前值。实现 `wrap(name, fn, options)`：显式名称、保留 `this` 和参数类型、返回 `Promise<Awaited<R>>`、异常或拒绝不写缓存；包装选项 camelCase（`serializer`、`excludes`、`ttl`、`updateTtl`、`writeOnly`），其余键原样 JSON 编码进保留选项 ARGV；`ignoreBackendErrors: true` 时读错误当未命中、写错误丢弃并用 `console.error` 打一条。维护方法 `purge`、`vacuum`、`getSize` 先接单键对。
- `src/index.ts` 和 `package.json`：按设计文档导出主入口名字，增加适配器子路径导出和可选 peer 依赖。
- 集成测试（单机 Redis，用 `Bun.spawn` 调 docker CLI 起本地 `redis:alpine`）：匿名函数、相同源码不同名称可分、不同参数分条、跨进程命中、容量淘汰、键级 TTL、只写模式、错误传播，对应设计文档第一步验收清单。
- 文档：把默认 JSON 在参数编码和结果序列化上的风险写进面向开发者的说明。
- 打包验证：分别用 Bun、Node 22.18 原生类型剥离、至少一个打包器实际跑一次 Lua 调用。

## 阶段四：部署形态与维护操作（第二步验收）

- 增加 `MultipleKeying`、`ClusterSingleKeying`、`ClusterMultipleKeying`，集群模式下用哈希标签保证键对落在同一个 slot。
- 完成 purge 的 SCAN/UNLINK 分批清理、vacuum 的 Lua 扫描与游标终止；覆盖扫描过程中键消失、大删除分批（避开 Lua `unpack` 上限）、GDSF/vacuum 每个成员删两个字段的情况。
- 包装器的字段级 TTL 在最新稳定版 Redis 和 Valkey 上实测，并验证 vacuum 会清掉字段过期后留下的索引成员。
- 搭三节点集群集成测试，跑集群下的同 slot 操作、清理和 vacuum。

## 阶段五：其余策略与扩展（第三步验收）

- 移植其余策略和脚本：LFU、FIFO、FIFO-T、LRU-T、LRU-TR、MRU、RR、GDSF、Hyperbolic，以及策略自己的选项（GDSF 的 `cost`、LRU-TR 的 `reject_p`）。每个策略都要在真实服务器上测淘汰顺序、容量变化和选项行为。LRU-T 移植完成后把默认策略从 `lruPolicy` 切到 `lruTPolicy`，与 Python 对齐。
- `src/handler.ts`、可选序列化器；如果以后决定要同步接口，这里补同步适配器和同步路径。
- 按需要增加其他客户端适配器（Python 端有 redis、valkey、glide 三家），每个适配器单独跑集成测试并记录验证过的最旧版本。
- 可选的类方法装饰器，内部直接调用同一个 `wrap`，名称仍然要求显式传入。
- 只读、不走缓存的模式上下文和统计，按需要再补。

## 每阶段的检查

每阶段结束跑 `bun check`、`bun fmt`、`bun test`，集成测试按阶段加入 CI。
