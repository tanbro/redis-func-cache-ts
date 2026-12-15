/**
 * Per-call sub-key hashing — port of Python `hashing.py`.
 *
 * Pure: no Redis IO. Bytecode is part of the default fingerprint by design
 * (in TS: function source text/identity is part of the fingerprint); do not
 * add an opt-out knob to built-in policies.
 */

export {};
