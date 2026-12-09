import {createHash} from 'node:crypto';
import {readFile, realpath} from 'node:fs/promises';
import {isAbsolute} from 'node:path';

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});
export async function verifyPng(imagePath) {
  if (typeof imagePath !== 'string' || !isAbsolute(imagePath)) throw new TypeError('Host output needs an absolute local PNG path');
  const path = await realpath(imagePath);
  const bytes = await readFile(path);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!bytes.subarray(0, signature.length).equals(signature)) throw new TypeError('Host output is not a PNG');
  let width, height, hasData = false;
  for (let offset = signature.length; offset + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const end = offset + 8 + size;
    if (end + 4 > bytes.length) throw new TypeError('Host PNG chunk extends past the recorded artifact');
    let checksum = 0xffffffff;
    for (let i = offset + 4; i < end; i++) checksum = (checksum >>> 8) ^ crcTable[(checksum ^ bytes[i]) & 0xff];
    if (((checksum ^ 0xffffffff) >>> 0) !== bytes.readUInt32BE(end)) {
      throw new TypeError('Host PNG chunk has an invalid length or checksum');
    }
    if (offset === signature.length) {
      if (type !== 'IHDR' || size !== 13) throw new TypeError('Host PNG lacks a valid header');
      width = bytes.readUInt32BE(offset + 8);
      height = bytes.readUInt32BE(offset + 12);
      if (!width || !height || width > 0x7fffffff || height > 0x7fffffff) throw new TypeError('Host PNG dimensions are invalid');
    }
    if (type === 'IDAT') hasData ||= size > 0;
    if (type === 'IEND') {
      if (size !== 0 || !hasData || end + 4 !== bytes.length) throw new TypeError('Host PNG ends before its complete image data');
      return { path, mimeType: 'image/png', width, height, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    }
    offset = end + 4;
  }
  throw new TypeError('Host PNG does not contain complete image data');
}

