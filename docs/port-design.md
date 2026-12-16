# TypeScript 移植设计

基线是 TS 脚手架 `9af343f` 和 Python 参考实现 `1f53954`。下面记录已经确认的设计决定。

## 范围

第一版只做异步接口，先对齐 Python 的行为，TS 使用独立命名空间：不读也不写 Python 端的缓存条目。以下内容不在第一版范围内：

- 同步接口和同步适配器：永久否决，不提供（理由见 `adr-0001-no-sync-and-remaining-plan.md`）；
- 与 Python 共享缓存条目的编码和迁移协议；
- 处理器扩展、可选序列化器、额外客户端适配器。

## 整体结构

沿用 Python 端的分工：一个缓存等于 `Policy(keying, hasher, scripts)`，声明在 Scripts，动作在 Policy，cache 层只通过 `Policy.locate`、get/put 和维护操作与策略打交道。Hasher 和 Scripts 是纯函数，不做 Redis IO；Keying 负责键名和键生命周期操作。策略无状态，`prefix`、`name` 每次调用显式传入，预设是共享实例，不拷贝也不绑定。

数据布局与 Python 一致：每个缓存条目占一对键，`:0` 是索引（一般是 ZSET，RR 用 SET），`:1` 是 `hash_value → 序列化结果` 的 HASH。集群版本用哈希标签保证 `:0` 和 `:1` 落在同一个 slot。get、put、vacuum 的每一步都由单个 Lua 脚本原子执行。

cache 构造函数的 `ttl` 作用于整对键；包装器的 `ttl` 作用于单个 HASH 字段（依赖 Redis 7.4+ / Valkey 9.0+ 的字段过期）。vacuum 负责清掉字段过期后留在索引里的成员。

## 函数身份和键

每个被包装函数必须由调用方传入一个稳定的名称，例如 `catalog:get-product:v1`。名称就是函数身份：不做函数名推断，不把运行时源码算进持久指纹，因为转译、压缩会改源码，相同源码也可能闭包捕获不同值。调用方改版本时改名称；同一个命名空间里复用同一个名称时，要保证背后的计算和缓存结果可以互换。

- 键对：`SingleKeying` 的键基是 `prefix + key`，同一个 cache 下所有名称共用一对键；`MultipleKeying` 的键基是 `prefix + key + ":" + name`，每个名称一对键。集群版本在可变部分外面加花括号作为哈希标签：`ClusterSingleKeying` 用 `prefix + "{" + key + "}"`，`ClusterMultipleKeying` 用 `prefix + key + ":{" + name + "}"`。每对键末尾固定是 `:0`（索引）和 `:1`（结果哈希）。
- 哈希子键：指纹始终是“名称 + 过滤后的参数编码”。共用键对时，不同名称落在不同字段，不会互相读到对方的缓存；同名同参数的调用跨进程能命中。
- `this` 默认不进哈希；影响结果的接收者状态要放进名称、改用显式参数或自定义 Hasher。
- 键名片段校验：`prefix`、keying 的 `key` 和包装名称都不能包含 `* ? [ ] \ { }`，名称不能为空；违反时抛 `Error`。

## 参数编码和 excludes

默认参数编码直接用 `JSON.stringify` 处理参数数组（排除路径处理之后），不做特殊标记。下面的情况会丢失区别或报错，由文档向开发者说明，需要时改用自定义 Hasher：

- 数组里的 `undefined`、`NaN`、`±Infinity` 都会变成 `null`，和显式的 `null` 无法区分；
- 对象里值为 `undefined` 的属性会被丢掉；函数和 Symbol 属性也会被丢掉；
- `-0` 和 `0` 编码相同；
- `bigint`、循环引用会抛错；
- 对象属性按插入顺序输出，但整数形式的键会排到前面；带 `toJSON` 的对象和 `Date` 会按 `toJSON` 的结果参与编码。

`excludes` 是路径数组，路径从调用参数数组出发：

- `[[1]]` 排除整个第二个参数；
- `[[0, "session"]]` 排除第一个对象参数的 `session` 字段；
- `[[0, "opts", "token"]]` 可以继续往下一层，数组元素用数字下标。

实现沿路径做浅拷贝再删除，不改动原参数；被包装函数照常拿到完整原始参数。路径在包装时校验（非空，每段是字符串或非负整数，否则抛 `TypeError`）；某次调用里路径不存在就跳过，不当错误。

## 结果序列化和未命中

Serializer 的形态是：

```ts
interface Serializer {
  serialize(value: unknown): string | Uint8Array;
  deserialize(data: Uint8Array): unknown;
}
```

适配器把从 Redis 读到的值统一归一化成 `Uint8Array` 交给 `deserialize`。未命中由 Redis 的空回复在读取层判断，不调用反序列化，所以任何可缓存结果都不会和未命中混淆。

默认序列化器是 JSON，用 `TextEncoder`/`TextDecoder` 做 UTF-8 转换。默认 JSON 覆盖 JSON 能往返的值；顶层 `undefined`、函数、Symbol 序列化不出字节，`bigint`、循环引用会抛错，`NaN`/`±Infinity` 变成 `null`，`Date` 变成 ISO 字符串，二进制和特殊类型需要自定义 Serializer。这些风险写进面向开发者的文档。

序列化和反序列化失败直接抛给调用方：写入前失败就不写缓存，读取时解码失败就当错误抛出，不当作未命中，也不悄悄跳过。

## 客户端适配器

第一个客户端家族是 node-redis（npm 包 `redis`）。用户只把客户端或返回客户端的 factory 交给 `FuncCache`，适配器由库内部按客户端命令面识别并创建；主入口运行时不导入 `redis`，`redis` 是可选 peerDependency，开发依赖里安装供集成测试使用。peer 范围放宽到 `>=4.7.1 <7`，覆盖 4.x、5.x、6.x（池对象功能需要 5+）；内部适配器接受普通客户端、集群客户端和 `createClientPool()` 返回的池对象；池对象没有 `scanIterator`，扫描时退回逐页调用 `scan()`，其余命令同样走池对象的命令面。4.x 的 `scanIterator` 逐个产出 key，5.x/6.x 成批产出，适配器两种都兼容。

此后加入三个家族，都沿用同一套注册方式：动态 `import()` 探测包是否存在，`instanceof` 导出的客户端类，`family` 显式参数可跳过探测（仍校验）。探测前先看客户端是否有该家族必备的方法（hint），不满足就不加载包，用 node-redis 的项目不会去加载 valkey-glide 的原生绑定。

- **ioredis**（`ioredis >=5.0.0 <7`）：`Redis` 与 `Cluster` 同包同命令面，一个适配器覆盖两种拓扑。普通命令把 bulk 回包按 UTF-8 解码成 `string`，二进制缓存值会被静默损坏，所以脚本和 `SCAN` 一律走 `callBuffer`（类型声明里有，`evalBuffer` 没有），与用户的客户端选项无关。集群下有两处差异：`SCAN` 只打单个节点，改为对 `nodes("master")` 逐节点扫描；多 key 的 `DEL`/`UNLINK` 跨 slot 时服务端报 `CROSSSLOT`，改为先按 hash slot 分组再逐组发送。
- **valkey-glide**（`@valkey/valkey-glide >=2.0.0 <3`；2.7.0 之前的版本没有 Windows 二进制）：脚本走 `invokeScript(Script, { keys, args, decoder })`，客户端自己处理脚本加载和 NOSCRIPT 回退；默认的 String 解码器遇到非法 UTF-8 会抛异常，所以显式用 `Decoder.Bytes`。`Script` 是需要显式释放的原生对象，按"模块 × 脚本文本"缓存一份、进程存活期间不释放（脚本文本集合固定且很小，而 factory 模式下适配器每次调用都新建）。集群的 `SCAN` 用有状态的 `ClusterScanCursor`，由工厂按拓扑决定给适配器哪种游标；跨 slot 的多 key 命令由 Glide 自己拆分。
- **Bun 内置客户端**（`bun` 模块的 `RedisClient`，无需 peerDependency）：只支持单机，服务端需 Redis ≥ 7.2。所有操作走通用的 `send(command, args)`。它把 bulk 回包按 UTF-8 解码成文本，`{ buffer: true }` 在 Bun 1.4.5 及之前对 `send()` 不生效，拿不到脚本的原始字节。

由此给适配器契约加了 `binarySafe` 标记：策略写入前检查，编码结果不是文本而适配器又不保证字节安全时抛 `TypeError`。`json`、`superjson` 的输出是合法 UTF-8 文本，经任何客户端往返无损；`msgpack`、`cbor` 经 Bun 内置客户端会被拒绝而不是存成坏数据。Bun 内置适配器是唯一标记为 `false` 的，其余家族读取未解码的字节。Bun 让 `send()` 返回字节后，只需改这一个标记，适配器其余代码已经同时接受文本和字节两种回包。

- 适配器不负责建立连接，要求调用方先 `connect()` 好客户端再传入；客户端未连接按后端错误处理。
- 脚本执行用 `EVALSHA`，收到 `NOSCRIPT` 时改用 `EVAL` 重试并记住已加载脚本；普通连接错误照常抛出，不做重试。
- 值回复统一归一化成 `Uint8Array`；空回复单独识别为未命中。
- 适配器把客户端命令抛出的错误原样抛出，不包装成新类型。cache 把适配器命令调用抛出的任何错误当作后端错误；序列化错误发生在适配器调用之外，不受影响。

`ignoreBackendErrors: true` 时，读错误当作未命中并继续执行函数，写错误丢弃写入并照常返回函数结果，同时用 `console.error` 打一条错误，不提供额外的 logger 选项。默认 `false`，错误直接抛给调用方。

## 公开 API

创建 cache：

```ts
const cache = new FuncCache({
  client,
  prefix: "func-cache:",
  maxsize: 1024,
  ttl: 3600,
  updateTtl: true,
  policy: lruPolicy,
  serializer: jsonSerializer,
  ignoreBackendErrors: false,
});
```

默认值沿用 Python：`prefix = "func-cache:"`、`maxsize = 1024`、`ttl = 3600`（秒）、`updateTtl = true`、`ignoreBackendErrors = false`、JSON 序列化、默认策略 `lruTPolicy`。这些字段实例上可读可改，每次调用读当前值。

The `cache.serializer` setter accepts a `SerializerSelection`. Custom instances and `"json"`
take effect immediately. Other names are validated on assignment and loaded when a wrapped call
next uses the default. The getter returns the last resolved instance. Each invocation captures
its own selection, and a pending load cannot overwrite a newer selection.

`client` 和 `factory` 二选一。`factory` 返回客户端（可以是同步函数或 Promise；普通客户端、集群客户端或 pool 均可），每个被包装函数的一次调用开始时解析一次，读取和写入共用同一个适配器和客户端；`purge`、`vacuum`、`getSize` 每次调用解析一次。factory 应返回轻量客户端（例如一个在每条命令内部借还连接的 pool），不要在用户函数执行期间长期占住连接。

### 类方法装饰器

`cache.decorate(name, options?)` 返回标准 ECMAScript 类方法装饰器，内部直接委托给同一个 `wrap`，名称仍然必须显式传入，只接受类方法（实例方法或静态方法），只支持异步方法，返回 `Promise<R>`。标准装饰器语法需要 TypeScript 或打包器做转换（TypeScript 目标为 ES2022 或更低时才会输出装饰器转换代码）；Node 原生类型剥离不转换装饰器语法。

```ts
class CatalogService {
  @cache.decorate("catalog:get-product:v1", { ttl: 60 })
  async getProduct(id: string) {
    return loadProduct(id);
  }
}
```

### 包装函数

包装函数是通用入口：

```ts
const cached = cache.wrap("catalog:get-product:v1", fn, options);
```

异步适配器下，包装器接受普通函数和返回 Promise 的函数，保留参数类型和 `this`，返回 `Promise<Awaited<R>>`。抛异常或 Promise 被拒绝时不写缓存。

包装选项只保留这几个角色，命名用 camelCase：

- `serializer`：结果序列化器；
- `excludes`：排除路径数组；
- `ttl`：字段级 TTL；
- `updateTtl`：覆盖 cache 级的 `updateTtl`；
- `writeOnly`：照常执行函数并写缓存，只是不先读缓存。

其余写在同一个选项对象里的键原样 JSON 编码进保留选项 ARGV，由需要它的策略自己解释（如 `cost`、`reject_p`），包装器不做键名校验。

策略用位置参数组合：`new Policy(keying, hasher, scripts)`。内置预设导出为共享实例，覆盖 LRU、LRU-T、LRU-TR、LFU、FIFO、FIFO-T、MRU、RR、GDSF、Hyperbolic，每种策略都带 single、multiple、cluster、cluster-multiple 四种键型组合。默认策略是 `lruTPolicy`，与 Python 的默认策略一致。

维护操作挂在 cache 上，不带名称参数，作用于这个 cache 下全部名称的键对：`purge(batchSize?)`、`vacuum(batchSize?)`、`getSize()`。SingleKeying 下各名称本来就共用一对键，按名称清没有可靠边界；改名换版本后旧名称的条目变成不可达，交给淘汰或 TTL 自然消失，需要立刻清空就整缓存 purge。

## 运行模式和统计

对应 Python 的 `Mode` / `Stats` 和 `get_mode` / `set_mode` / `reset_mode` / `mode_context` / `no_cache` / `read_only` / `write_only` / `stats_context`。Python 用 `ContextVar` 隔离线程和协程，TS 没有可比的"每个任务自动复制上下文"的机制，载体改为每个 cache 实例一个 `AsyncLocalStorage`，store 同时持有当前模式（`Mode`）和当前统计对象（`Stats | null`）。被包装函数在第一次 `await` 之前同步读一次 store，整个调用沿用这一次快照，和 Python 一样。

模式是三个布尔标志 `read` / `write` / `exec`，默认全开。`getMode()` 返回副本，改副本不影响缓存；`Mode.with(patch)` 对应 `dataclasses.replace`。未命中且 `exec` 为假时抛 `CacheMissError`，不执行函数。包装选项 `writeOnly` 与模式叠加：读缓存的条件是 `mode.read && !writeOnly`。

Python 的 `with` 上下文管理器在 TS 里是回调作用域：`cache.modeContext(mode, fn)`、`cache.noCache(fn)`、`cache.readOnly(fn)`、`cache.writeOnly(fn)`、`cache.statsContext(stats, fn)`，都返回 `Promise<Awaited<ReturnType(fn>>>`，内部是一次 `AsyncLocalStorage.run()`。每次调用新建一个 store 对象，作用域跟随 `fn` 的异步链——`fn` 里 `await` 的、以及 `fn` 里派生出去的异步工作（包括作用域结束后才完成的）都看到这个 store；`fn` 结算后调用方自己的上下文不变。作用域可以嵌套，最内层生效。

便捷方法只翻转自己的标志、保留外层其余标志：`noCache` 关读写，`writeOnly` 关读，`readOnly` 关写并关执行。`readOnly` 未命中抛 `CacheMissError` 这一点与 Python 当前源码不同（Python 源码保留 `exec=True`，未命中会执行函数），与 Python 文档一致；Python 版正在按文档口径修复。

`setMode(mode)` / `resetMode(token)` 是给不适合回调作用域的框架集成用的原始接口。`AsyncLocalStorage` 无法替换当前续体的 store，所以 `setMode` 是原地修改当前作用域的 store：在它的作用域内立刻生效，对共享同一作用域的并发分支也可见，直到 `resetMode`。回调作用域之外的调用共享 cache 的根作用域，在那里 `setMode` 等于改整个 cache 实例的默认模式。需要隔离时用回调作用域，不要在根作用域里用 `setMode`。`resetMode` 会校验 token 所属作用域，跨作用域抛 `Error`。

`Stats` 的计数是 `count` / `read` / `write` / `exec` / `miss` / `hit` / `err`，口径与 Python 一致：

| 计数 | 何时加一 |
| --- | --- |
| `count` | 每次调用被包装函数 |
| `read` | 一次 get 成功完成（只有模式允许读时才会发起） |
| `write` | 一次 put 成功完成 |
| `hit` / `miss` | get 找到 / 没找到条目 |
| `exec` | 用户函数成功返回 |
| `err` | 后端错误，无论是否被 `ignoreBackendErrors` 吞掉 |

被吞掉的读错误不计 `miss`，用户函数抛错不计 `exec`。没有激活统计对象时只多一次 store 读取，没有任何额外开销。`statsContext(fn)` 新建 `Stats` 并随结果一起返回 `{ stats, result }`；`statsContext(stats, fn)` 累计到已有对象上，嵌套时只有最内层的 `Stats` 被计数。

公开导出放在主入口 `redis-func-cache`：`FuncCache`、`Mode`、`Stats`、`Policy`、`SingleKeying`、可配置的哈希类 `JsonHasher`（算法选 md5/sha1/sha256/sha512，摘要编码选 hex/base64）、`LruScripts`、`lruPolicy`、`jsonSerializer` 和异常类 `BaseCacheError`、`CacheMissError`。默认哈希是 JSON 参数加 SHA-256 十六进制，不移植 Python 的预设矩阵。适配器留在库内部，不对外暴露。

## Lua 和打包

Lua 文本放在普通 TS 模块里导出字符串，每个脚本只保留一份可编辑源。源码按 Node 22.18 原生类型剥离和 Bun 的要求写：不用 enum、namespace，相对导入带 `.ts` 扩展名。库直接发布 TS 源码，没有构建步骤。

get/put 的 ARGV 协议沿用 Python：`ext_args` 从 `ARGV[7]` 开始，保留选项 JSON 放在最后；用协议测试钉住这个顺序。移值 Python 脚本时保留 `unpack` 分批和 vacuum 游标终止等已知约束。

## 测试方式

集成测试用测试辅助通过 `node:child_process` 调用 docker CLI，起本地已有的 `redis:alpine` 镜像，动态取端口并在结束时清理，不引入 testcontainers。只跟踪最新稳定版，字段 TTL 用最新 Redis 和 Valkey 验证；三节点集群也沿用同一套 docker 调用。

开发和测试链路用 Node：Vitest 跑测试，TypeScript 7 原生 `tsc` 做类型检查，Prettier 格式化。`package-lock.json` 提交进仓库，CI 用 `npm ci` 安装；`bun.lock` 不提交，Bun 作为受支持的运行时直接使用 npm 装好的 `node_modules`。CI 用 Node 22 和最新版跑类型检查、格式检查、全量测试和覆盖率；另设 Bun job 用 Bun 跑 vitest（Bun 内置客户端的测试在 Node 下自动跳过，另有客户端家族的集成套件），另有任务验证各可选客户端包的下限版本。打包器验证至少用一个打包器把源码打包后实际跑一次 Lua 调用。
