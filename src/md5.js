// RFC 1321, used only for the legacy Pixiv client header.
const shifts = [
  [7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]
];
const constants = Array.from({length: 64}, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));

export function md5(text) {
  const bytes = new TextEncoder().encode(text);
  const data = new DataView(new ArrayBuffer(Math.ceil((bytes.length + 9) / 64) * 64));
  new Uint8Array(data.buffer).set(bytes);
  data.setUint8(bytes.length, 128);
  data.setBigUint64(data.byteLength - 8, BigInt(bytes.length) * 8n, true);
  const hash = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let offset = 0; offset < data.byteLength; offset += 64) {
    let [a, b, c, d] = hash;
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      const expressions = [(b & c) | (~b & d), (d & b) | (~d & c), b ^ c ^ d, c ^ (b | ~d)];
      const word = [i, 5 * i + 1, 3 * i + 5, 7 * i][round] % 16;
      const sum = (a + expressions[round] + constants[i] + data.getUint32(offset + word * 4, true)) | 0;
      const shift = shifts[round][i % 4];
      [a, b, c, d] = [d, (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0, b, c];
    }
    for (const [i, value] of [a, b, c, d].entries()) hash[i] = (hash[i] + value) | 0;
  }
  const output = new DataView(new ArrayBuffer(16));
  hash.forEach((value, i) => output.setUint32(i * 4, value, true));
  return Array.from(new Uint8Array(output.buffer), value => value.toString(16).padStart(2, '0')).join('');
}
