/**
 * redis-func-cache: decorators that cache function results in Redis/Valkey.
 *
 * TypeScript port of the Python library `redis_func_cache`
 * (https://github.com/tanbro/redis_func_cache). Design decisions live in
 * `docs/port-design.md`.
 */

export {
  DEFAULT_MAXSIZE,
  DEFAULT_PREFIX,
  DEFAULT_TTL,
  MAX_FINGERPRINT_HASH_ENTRIES,
} from "./constants.ts";
export { BaseCacheError, CacheMissError } from "./exceptions.ts";
export { BaseHandler, type Handler, type HandlerContext, type MaybePromise } from "./handler.ts";
export {
  JsonHasher,
  applyExcludes,
  encodeJsonArgs,
  validateExcludes,
  type DigestEncoding,
  type ExcludePath,
  type Excludes,
  type HashAlgorithm,
  type Hasher,
  type JsonHasherOptions,
} from "./hashing.ts";
export {
  FORBIDDEN_KEY_CHARS,
  ClusterMultipleKeying,
  ClusterSingleKeying,
  Keying,
  MultipleKeying,
  SingleKeying,
  validateKeyFragment,
} from "./keying.ts";
export {
  Policy,
  fifoClusterMultiplePolicy,
  fifoClusterPolicy,
  fifoMultiplePolicy,
  fifoPolicy,
  fifoTClusterMultiplePolicy,
  fifoTClusterPolicy,
  fifoTMultiplePolicy,
  fifoTPolicy,
  gdsfClusterMultiplePolicy,
  gdsfClusterPolicy,
  gdsfMultiplePolicy,
  gdsfPolicy,
  hyperbolicClusterMultiplePolicy,
  hyperbolicClusterPolicy,
  hyperbolicMultiplePolicy,
  hyperbolicPolicy,
  lfuClusterMultiplePolicy,
  lfuClusterPolicy,
  lfuMultiplePolicy,
  lfuPolicy,
  lruClusterMultiplePolicy,
  lruClusterPolicy,
  lruMultiplePolicy,
  lruPolicy,
  lruTClusterMultiplePolicy,
  lruTClusterPolicy,
  lruTMultiplePolicy,
  lruTPolicy,
  lruTrClusterMultiplePolicy,
  lruTrClusterPolicy,
  lruTrMultiplePolicy,
  lruTrPolicy,
  mruClusterMultiplePolicy,
  mruClusterPolicy,
  mruMultiplePolicy,
  mruPolicy,
  rrClusterMultiplePolicy,
  rrClusterPolicy,
  rrMultiplePolicy,
  rrPolicy,
  type GetOptions,
  type Located,
  type PutOptions,
} from "./policies/index.ts";
export {
  FifoScripts,
  FifoTScripts,
  GdsfScripts,
  HyperbolicScripts,
  LfuScripts,
  LruScripts,
  LruTScripts,
  LruTrScripts,
  MruScripts,
  RrScripts,
  Scripts,
  buildGetArgs,
  buildPutArgs,
  encodeOptions,
  type OptionsMap,
  type ScriptArgument,
  type ScriptText,
} from "./scripts.ts";
export {
  defineSerializer,
  encodedToBytes,
  isSerializerName,
  jsonSerializer,
  resolveSerializer,
  SERIALIZER_NAMES,
  type Encoded,
  type Serializer,
  type SerializerName,
  type SerializerSelection,
} from "./serializers.ts";
export {
  FuncCache,
  Mode,
  Stats,
  type ClientFactory,
  type ModeToken,
  type FuncCacheOptions,
  type WrappedFunction,
  type WrapOptions,
} from "./cache.ts";
export type { Client, ClientFamily } from "./adapters/create.ts";
