// A minimal stored (uncompressed) ZIP writer for downloading several WAVs as
// one file. WAV barely compresses, so storing loses nothing; every timestamp is
// 1980-01-01 so equal files give an identical archive.
const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// files: [{name, data: Uint8Array}] → the archive as parts for a Blob, so large
// WAVs are not copied into one buffer.
export function zipStored(files) {
  const parts = [], central = [], encoder = new TextEncoder();
  let offset = 0;
  const header = (size, fill) => { const bytes = new Uint8Array(size); fill(new DataView(bytes.buffer)); return bytes; };
  for (const { name, data } of files) {
    const path = encoder.encode(name), crc = crc32(data), size = data.length;
    if (size >= 0xffffffff || offset >= 0xffffffff) throw new Error('Stems are too large for one ZIP file');
    // Shared fields: version 2.0, UTF-8 names, stored, DOS date 1980-01-01.
    const common = (view, at) => {
      view.setUint16(at, 20, true); view.setUint16(at + 2, 0x0800, true); view.setUint16(at + 4, 0, true);
      view.setUint16(at + 6, 0, true); view.setUint16(at + 8, 0x21, true); view.setUint32(at + 10, crc, true);
      view.setUint32(at + 14, size, true); view.setUint32(at + 18, size, true); view.setUint16(at + 22, path.length, true);
    };
    parts.push(header(30, view => { view.setUint32(0, 0x04034b50, true); common(view, 4); }), path, data);
    central.push(header(46, view => {
      view.setUint32(0, 0x02014b50, true); view.setUint16(4, 20, true); common(view, 6);
      view.setUint32(42, offset, true);
    }), path);
    offset += 30 + path.length + size;
  }
  const size = central.reduce((sum, part) => sum + part.length, 0);
  parts.push(...central, header(22, view => {
    view.setUint32(0, 0x06054b50, true); view.setUint16(8, files.length, true); view.setUint16(10, files.length, true);
    view.setUint32(12, size, true); view.setUint32(16, offset, true);
  }));
  return parts;
}
