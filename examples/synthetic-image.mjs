import { crc32, deflateSync } from 'node:zlib';

function chunk(type, payload) {
  const name = Buffer.from(type);
  const bytes = Buffer.alloc(payload.length + 12);
  bytes.writeUInt32BE(payload.length);
  name.copy(bytes, 4);
  payload.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(Buffer.concat([name, payload])), payload.length + 8);
  return bytes;
}

/** Procedural opaque 8-bit RGB rectangles with a light-to-dark ramp. */
export function syntheticPng(width = 144, height = 180, variant = 0) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  const stride = 1 + width * 3;
  const pixels = Buffer.alloc(height * stride);
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const foreground = x > width/4 && x < width*0.6 && y > height/3 && y < height*0.8;
    const luma = Math.round(40 + 165*x/width);
    const color = variant === 1 ? [luma,luma,luma] : foreground ? (variant === 2 ? [45,138,172] : [172,82,45]) : [luma,Math.round(40+y*70/height),94];
    const index = y*stride+1+x*3;
    for (let channel=0;channel<3;channel++) pixels[index+channel]=color[channel];
  }
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}
