'use strict';
// bigint-buffer 1.1.5 (Apache-2.0, https://github.com/no2chem/bigint-buffer),
// its pure-JS path only: the code below is the package's own fallback for when
// the native addon does not load, unchanged. See README.md for why.

Object.defineProperty(exports, '__esModule', { value: true });

/** A little-endian buffer as a BigInt. */
function toBigIntLE(buf) {
  const reversed = Buffer.from(buf);
  reversed.reverse();
  const hex = reversed.toString('hex');
  if (hex.length === 0) {
    return BigInt(0);
  }
  return BigInt(`0x${hex}`);
}
exports.toBigIntLE = toBigIntLE;

/** A big-endian buffer as a BigInt. */
function toBigIntBE(buf) {
  const hex = buf.toString('hex');
  if (hex.length === 0) {
    return BigInt(0);
  }
  return BigInt(`0x${hex}`);
}
exports.toBigIntBE = toBigIntBE;

/** A BigInt as a little-endian buffer of `width` bytes. */
function toBufferLE(num, width) {
  const hex = num.toString(16);
  const buffer = Buffer.from(hex.padStart(width * 2, '0').slice(0, width * 2), 'hex');
  buffer.reverse();
  return buffer;
}
exports.toBufferLE = toBufferLE;

/** A BigInt as a big-endian buffer of `width` bytes. */
function toBufferBE(num, width) {
  const hex = num.toString(16);
  return Buffer.from(hex.padStart(width * 2, '0').slice(0, width * 2), 'hex');
}
exports.toBufferBE = toBufferBE;
