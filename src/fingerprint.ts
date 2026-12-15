/**
 * Function fingerprinting — port of Python `fingerprint.py`.
 *
 * Anchors exclude filters on bound signatures: never index arguments by
 * enumeration order, never exclude catch-all (`...rest`) parameters as a
 * whole — either collapses the hash to function identity, i.e. silent
 * wrong-result cache hits.
 */

export {};
