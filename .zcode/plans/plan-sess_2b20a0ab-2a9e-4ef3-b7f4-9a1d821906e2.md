## Context

Python 版 `redis_func_cache` 1.0 新增了 Handler 系统（`handler.py` + ADR 0005）：在缓存的四个序列化边界（写路径 serialize 前后、读路径 deserialize 前后）插入钩子，典型用途是把大值卸载到对象存储。TS 版 `src/handler.ts` 目前是空 stub，且 `docs/port-design.md` 把"处理器扩展"列为首版范围之外——现在核心（cache/policy/serializer）已全部落地、测试全绿，是实现它的时机。用户已确认：TS 版采用**一组 4 个钩子**（塌缩 Python 的 plain/*_async 双组，因为 TS wrap 后的函数总是异步执行）。

## 设计

### 1. `src/handler.ts` — 新内容

- `export interface HandlerContext`（冻结字段，对齐 Python `HandlerContext`）：
  - `keys: readonly [KeyName, KeyName]`（来自 `policy.locate`，与传给 policy 的 `located` 同一对象）
  - `hashValue: string`
  - `func: (...args: unknown[]) => unknown`（被包装的原函数）
  - `args: readonly unknown[]`（excludes 过滤后的有效参数；TS 无 kwargs）
- `export interface Handler`（纯结构接口，对应 `HandlerProtocol`）：
  - `beforeSerialize(value: unknown, ctx): MaybePromise<[boolean, unknown]>`
  - `afterSerialize(value: Encoded, ctx): MaybePromise<Encoded>`
  - `beforeDeserialize(value: Uint8Array, ctx): MaybePromise<[boolean, unknown]>`
  - `afterDeserialize(value: unknown, ctx): MaybePromise<unknown>`
  - 其中 `MaybePromise<T> = T | Promise<T>`；返回约定与 Python 一致：`before_*` 返回 `[handled, value]`，`handled=true` 时跳过库自身的转换**及该路径上后续所有步骤（含配对的 `after_*`）**；`after_*` 直接返回替换值
  - `beforeDeserialize` 的 `handled=true` 时 value 是**最终结果**直接返回给调用者；`beforeSerialize` 的 `handled=true` 时 value 必须是 `Encoded`（string | Uint8Array）直接入库
- `export class BaseHandler implements Handler`：4 个 pass-through 默认实现（`[false, value]` / 原样返回），可实例化，裸实例即 no-op handler——镜像 Python `BaseHandler`
- 类型别名 `Encodable` 不引入：TS 端 `Encoded`（string | Uint8Array）已覆盖，写库值类型用现有 `Encoded` + `encodedToBytes`

### 2. `src/cache.ts` — 接线（镜像 Python `exec`/`aexec` 的调用点）

- `FuncCacheOptions` 增加 `handler?: Handler`；`WrapOptions` 增加 `handler?: Handler`
- 构造器存 `#handler`（**不做运行时验证**——镜像 Python ADR 0005 的"Rejected: runtime validation"决定，类型系统即契约）
- `wrap()` 内解析有效 handler：`options.handler ?? cache.handler`（对齐 Python `exec` 里 `handler ?? self._handler` 的 per-function 覆盖语义）；新增 `handler` getter/setter（setter 校验同 serializer 风格可略——保持与 Python 一致不校验，getter/setter 沿用现有模式但只做直通）
- `wrapped` 执行体内，`located` 计算后构建一次 `HandlerContext`（keys/hashValue 取自 located，func 为原 fn，args 为 filteredArgs）
- **读路径**（`!writeOnly` 且命中）：`beforeDeserialize(hit, ctx)` → await → handled 则直接 return 其 value（注意：此时返回的是 handler 给的最终结果，**不再过 serializer.deserialize**）；否则 `deserialize` 后过 `afterDeserialize`
- **写路径**：函数返回 `result` 后，`beforeSerialize(result, ctx)` → handled 则 `encodedToBytes`（string）或直接用其 Uint8Array 作为入库 Encoded，跳过 serialize 与 afterSerialize；否则 `serialize` 后过 `afterSerialize`。**调用者永远拿到原始 result**（handler 只影响存储）——镜像 Python
- 无 handler 时零开销直通（现有路径完全不变）

### 3. 导出

`src/index.ts` 增加 `export type { Handler, HandlerContext }` 与 `export { BaseHandler }`（from `./handler.ts`）。

### 4. 测试 `tests/handler.test.ts`（移植 `tests/test_handler.py` 的核心集）

Recording handler fixture（记录调用与 ctx），覆盖：

- 无 handler 行为不变
- `beforeSerialize` handled=false 用返回值继续 serialize；handled=true 跳过 serialize/afterSerialize 且入库原始 bytes
- `afterSerialize` 替换入库 bytes；调用者仍拿到原返回值
- `beforeDeserialize` handled=true 直接返回最终值（跳过 deserialize/afterDeserialize）；handled=false 替换待反序列化 bytes
- `afterDeserialize` 替换最终结果
- miss 时不调用读钩子；writeOnly 时写钩子仍走、读钩子不调
- ctx 内容正确（keys 为二元组、hashValue、func 是原函数、args 为 excludes 过滤后的有效参数）
- wrap 级 handler 覆盖 cache 级；未传时回落 cache 级
- 异步钩子（返回 Promise）与 sync 钩子都工作
- `BaseHandler` 裸实例 no-op 全周期；子类只覆写一个钩子也工作
- 单方法 duck-typed handler（不继承 BaseHandler）可用

## 关键文件

- `src/handler.ts`（重写 stub）
- `src/cache.ts`（options + wrap 接线）
- `src/index.ts`（导出）
- `tests/handler.test.ts`（新增）
- 参考实现：Python `src/redis_func_cache/handler.py`、`cache.py:666-912`（钩子调用点）、`docs/adr/0005-handler-system.md`

## 验证

1. `npm run typecheck` 通过
2. `npm test` 全绿（新增 handler 测试 + 现有 79 个不回归；集成测试需 docker，本地可用）
3. 检查无 handler 时现有测试字节级行为不变（现有 cache.test.ts 全绿即证明）
