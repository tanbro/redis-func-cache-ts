/**
 * Lua script declarations and ARGV builders — port of Python `scripts.py`.
 *
 * Pure: no Redis IO. Put ARGV contract: `extArgs` lands on ARGV[7] and the
 * reserved options JSON goes last (`buildPutArgs`). Reordering put arguments
 * means changing the Lua scripts and the protocol tests together.
 */

import type { Encoded } from "./serializers.ts";
import { LRU_GET_SCRIPT } from "./lua/lru_get.ts";
import { LRU_PUT_SCRIPT } from "./lua/lru_put.ts";
import { LRU_T_GET_SCRIPT } from "./lua/lru_t_get.ts";
import { LRU_T_PUT_SCRIPT } from "./lua/lru_t_put.ts";
import { LRU_TR_PUT_SCRIPT } from "./lua/lru_tr_put.ts";
import { LFU_GET_SCRIPT } from "./lua/lfu_get.ts";
import { LFU_PUT_SCRIPT } from "./lua/lfu_put.ts";
import { FIFO_GET_SCRIPT } from "./lua/fifo_get.ts";
import { FIFO_PUT_SCRIPT } from "./lua/fifo_put.ts";
import { FIFO_T_PUT_SCRIPT } from "./lua/fifo_t_put.ts";
import { GDSF_GET_SCRIPT } from "./lua/gdsf_get.ts";
import { GDSF_PUT_SCRIPT } from "./lua/gdsf_put.ts";
import { HYPERBOLIC_GET_SCRIPT } from "./lua/hyperbolic_get.ts";
import { HYPERBOLIC_PUT_SCRIPT } from "./lua/hyperbolic_put.ts";
import { RR_GET_SCRIPT } from "./lua/rr_get.ts";
import { RR_PUT_SCRIPT } from "./lua/rr_put.ts";
import { VACUUM_SCRIPT } from "./lua/vacuum.ts";

export type ScriptArgument = string | Uint8Array;
export type ScriptText = string;

export type OptionsMap = Record<string, unknown>;

export function encodeOptions(options?: OptionsMap): string {
  if (options === undefined) return "{}";
  const encoded = JSON.stringify(options);
  if (encoded === undefined) {
    throw new TypeError("reserved options must be JSON-encodable");
  }
  return encoded;
}

export function buildGetArgs(
  updateTtl: boolean,
  ttl: number,
  hashValue: string,
  options?: OptionsMap,
): ScriptArgument[] {
  return [
    updateTtl ? "1" : "0",
    String(ttl),
    hashValue,
    encodeOptions(options),
  ];
}

export function buildPutArgs(
  maxsize: number,
  updateTtl: boolean,
  ttl: number,
  hashValue: string,
  value: Encoded,
  fieldTtl: number,
  extArgs?: readonly ScriptArgument[],
  options?: OptionsMap,
): ScriptArgument[] {
  return [
    String(maxsize),
    updateTtl ? "1" : "0",
    String(ttl),
    hashValue,
    value,
    String(fieldTtl),
    ...(extArgs ?? []),
    encodeOptions(options),
  ];
}

export abstract class Scripts {
  abstract readonly getScriptText: ScriptText;
  abstract readonly putScriptText: ScriptText;
  readonly vacuumScriptText: ScriptText = VACUUM_SCRIPT;
  readonly indexStructure: "zset" | "set" = "zset";

  calcExtArgs(_options?: OptionsMap): readonly ScriptArgument[] | undefined {
    return undefined;
  }
}

export class FifoScripts extends Scripts {
  override readonly getScriptText: ScriptText = FIFO_GET_SCRIPT;
  override readonly putScriptText: ScriptText = FIFO_PUT_SCRIPT;
}

export class FifoTScripts extends Scripts {
  override readonly getScriptText: ScriptText = FIFO_GET_SCRIPT;
  override readonly putScriptText: ScriptText = FIFO_T_PUT_SCRIPT;
}

export class LfuScripts extends Scripts {
  override readonly getScriptText: ScriptText = LFU_GET_SCRIPT;
  override readonly putScriptText: ScriptText = LFU_PUT_SCRIPT;
}

export class HyperbolicScripts extends Scripts {
  override readonly getScriptText: ScriptText = HYPERBOLIC_GET_SCRIPT;
  override readonly putScriptText: ScriptText = HYPERBOLIC_PUT_SCRIPT;
}

export class GdsfScripts extends Scripts {
  static readonly DEFAULT_COST = 1.0;

  override readonly getScriptText: ScriptText = GDSF_GET_SCRIPT;
  override readonly putScriptText: ScriptText = GDSF_PUT_SCRIPT;

  override calcExtArgs(options?: OptionsMap): readonly ScriptArgument[] {
    const raw = options?.cost;
    const cost = raw === undefined ? GdsfScripts.DEFAULT_COST : Number(raw);
    if (!Number.isFinite(cost) || cost <= 0) {
      throw new Error(
        `cost must be a positive finite number, got ${String(raw)}`,
      );
    }
    return [String(cost)];
  }
}

export class LruScripts extends Scripts {
  override readonly getScriptText: ScriptText = LRU_GET_SCRIPT;
  override readonly putScriptText: ScriptText = LRU_PUT_SCRIPT;
}

export class LruTScripts extends Scripts {
  override readonly getScriptText: ScriptText = LRU_T_GET_SCRIPT;
  override readonly putScriptText: ScriptText = LRU_T_PUT_SCRIPT;
}

export class MruScripts extends Scripts {
  override readonly getScriptText: ScriptText = LRU_GET_SCRIPT;
  override readonly putScriptText: ScriptText = LRU_PUT_SCRIPT;

  override calcExtArgs(): readonly ScriptArgument[] {
    return ["mru"];
  }
}

export class RrScripts extends Scripts {
  override readonly getScriptText: ScriptText = RR_GET_SCRIPT;
  override readonly putScriptText: ScriptText = RR_PUT_SCRIPT;
  override readonly indexStructure: "zset" | "set" = "set";
}

export class LruTrScripts extends Scripts {
  static readonly DEFAULT_P = 0.5;

  readonly rejectP: number;
  override readonly getScriptText: ScriptText = LRU_T_GET_SCRIPT;
  override readonly putScriptText: ScriptText = LRU_TR_PUT_SCRIPT;

  constructor(rejectP: number = LruTrScripts.DEFAULT_P) {
    super();
    const probability = Number(rejectP);
    if (!Number.isFinite(probability) || probability < 0 || probability > 1) {
      throw new Error(`reject_p must be within [0, 1], got ${String(rejectP)}`);
    }
    this.rejectP = probability;
  }

  override calcExtArgs(options?: OptionsMap): readonly ScriptArgument[] {
    const raw =
      options?.reject_p === undefined ? this.rejectP : options.reject_p;
    const probability = Number(raw);
    if (Number.isNaN(probability) || probability < 0 || probability > 1) {
      throw new Error(`reject_p must be within [0, 1], got ${String(raw)}`);
    }
    return [String(probability)];
  }
}
