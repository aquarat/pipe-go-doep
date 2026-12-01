import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, zipStored } from './zip-store.js';

const join8 = parts => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(crc32(new Uint8Array()), 0);
});

test('stored zip lists every file with its bytes', () => {
  const files = [{ name: 'song-lead.wav', data: new Uint8Array([1, 2, 3, 4]) }, { name: 'song-bass.wav', data: new Uint8Array(1000).fill(7) }];
  const zip = join8(zipStored(files)), view = new DataView(zip.buffer);
  assert.deepEqual(join8(zipStored(files)), zip); // deterministic
  const end = zip.length - 22;
  assert.equal(view.getUint32(end, true), 0x06054b50);
  assert.equal(view.getUint16(end + 10, true), 2);
  let at = view.getUint32(end + 16, true);
  for (const file of files) {
    assert.equal(view.getUint32(at, true), 0x02014b50);
    const size = view.getUint32(at + 24, true), nameLength = view.getUint16(at + 28, true), local = view.getUint32(at + 42, true);
    assert.equal(new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength)), file.name);
    assert.equal(view.getUint32(at + 16, true), crc32(file.data));
    const data = local + 30 + view.getUint16(local + 26, true);
    assert.deepEqual(zip.subarray(data, data + size), file.data);
    at += 46 + nameLength;
  }
  // Cross-check with a real unzip when the host has one.
  let unzip = true;
  try { execFileSync('unzip', ['-v'], { stdio: 'ignore' }); } catch { unzip = false; }
  if (!unzip) return;
  const dir = mkdtempSync(join(tmpdir(), 'zip-store-'));
  try {
    writeFileSync(join(dir, 'stems.zip'), zip);
    execFileSync('unzip', ['-q', '-t', join(dir, 'stems.zip')]);
    execFileSync('unzip', ['-q', join(dir, 'stems.zip'), '-d', join(dir, 'out')]);
    assert.deepEqual(new Uint8Array(readFileSync(join(dir, 'out', 'song-bass.wav'))), files[1].data);
  } finally { rmSync(join(dir), { recursive: true, force: true }); }
});
