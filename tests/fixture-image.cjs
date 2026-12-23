const { crc32, deflateSync } = require("node:zlib");
function chunk(name, bytes) {
  const b = Buffer.alloc(bytes.length + 12);
  b.writeUInt32BE(bytes.length);
  b.write(name, 4);
  bytes.copy(b, 8);
  b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
  return b;
}
module.exports = () => {
  const side = 256;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side);
  header.writeUInt32BE(side, 4);
  header[8] = 8;
  header[9] = 2;
  const rgb = Buffer.alloc((side * 3 + 1) * side);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const p = y * (side * 3 + 1) + 1 + 3 * x;
      rgb[p] = 255;
      if ((x - 128) ** 2 + (y - 128) ** 2 > 100 ** 2)
        rgb[p + 1] = rgb[p + 2] = 255;
    }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("tEXt", Buffer.from("Comment\0private-metadata")),
    chunk("IDAT", deflateSync(rgb)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
};
