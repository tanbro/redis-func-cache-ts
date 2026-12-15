/**
 * Lua script declarations and ARGV builders — port of Python `scripts.py`.
 *
 * Pure: no Redis IO. Put ARGV contract: `ext_args` lands on ARGV[7] and the
 * reserved options JSON goes last (`buildPutArgs`). Reordering put arguments
 * means changing the Lua scripts and the golden tests together.
 */

export {};
