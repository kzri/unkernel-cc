// Which blocks of an ext4 file system hold nothing that is still in use? After an install those are the blocks of
// files that were deleted again (downloads, pip itself) and the log of the journal. They still have their old
// content, and scripts/mkdisk.mjs would pack it into the disk image. Only for a file system that was unmounted
// cleanly: then the block bitmaps on the disk are the truth and the journal's log is not read again.
//   read(number) returns block `number` (a Uint8Array of the block size, 4096 here) or undefined for one never written.
// Returns { stale: [block numbers], reason }: reason says why nothing is given when the file system is not one this
// knows how to read safely.
const BLOCK = 4096;
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const INCOMPAT = { recover: 0x4, journalDevice: 0x8, metaBg: 0x10, extents: 0x40, bits64: 0x80, inlineData: 0x8000 };
const KNOWN_INCOMPAT = 0x2 | 0x40 | 0x80 | 0x200 | 0x400 | 0x2000; // file types, extents, 64 bit, flexible groups, extended attributes in inodes, checksum seed
const RO_BIGALLOC = 0x200;
const EMPTY = new Uint8Array(BLOCK);

export function staleBlocks(read) {
  const none = (reason) => ({ stale: [], reason });
  const first = read(0);
  if (!first || first.length !== BLOCK) return none("no first block of 4096 bytes");
  const sb = view(first.subarray(1024, 2048));
  if (sb.getUint16(0x38, true) !== 0xef53) return none("not an ext file system");
  if (1024 << sb.getUint32(0x18, true) !== BLOCK) return none("not 4096-byte blocks");
  const incompat = sb.getUint32(0x60, true);
  if (!(sb.getUint16(0x3a, true) & 1) || incompat & INCOMPAT.recover) return none("not unmounted cleanly");
  if (incompat & ~KNOWN_INCOMPAT || !(incompat & INCOMPAT.bits64) || !(incompat & INCOMPAT.extents)) return none(`features this does not know (incompat 0x${incompat.toString(16)})`);
  if (sb.getUint32(0x64, true) & RO_BIGALLOC) return none("clusters instead of blocks (bigalloc)");
  const perGroup = sb.getUint32(0x20, true), firstData = sb.getUint32(0x14, true), descSize = sb.getUint16(0xfe, true);
  const blocks = sb.getUint32(0x04, true) + sb.getUint32(0x150, true) * 2 ** 32;
  if (firstData !== 0 || descSize < 64 || perGroup !== BLOCK * 8) return none("an unexpected layout");
  const groups = Math.ceil(blocks / perGroup);
  const descriptor = (g) => { const table = read(1 + Math.floor(g * descSize / BLOCK)); return table && view(table.subarray((g * descSize) % BLOCK, (g * descSize) % BLOCK + descSize)); };
  const stale = [];

  // Blocks the bitmaps count as free. (A group whose bitmap is not initialised has never had a block allocated.)
  for (let g = 0; g < groups; g++) {
    const d = descriptor(g);
    if (!d) return none(`no descriptor for group ${g}`);
    if (d.getUint16(0x12, true) & 0x2) continue;
    const bitmap = read(d.getUint32(0x00, true) + d.getUint32(0x20, true) * 2 ** 32) ?? EMPTY; // (never written: all zeros)
    const inGroup = Math.min(perGroup, blocks - g * perGroup);
    for (let i = 0; i < inGroup; i++) if (!(bitmap[i >> 3] & (1 << (i & 7))) && read(g * perGroup + i)) stale.push(g * perGroup + i);
  }

  // The journal's log, when the journal is empty (nothing to replay: its start is 0). Its first block, the
  // journal's own superblock, stays. Only for a journal in one piece, which is how mkfs makes it.
  const journalInode = sb.getUint32(0xe0, true), inodeSize = sb.getUint16(0x58, true), d0 = descriptor(0);
  if (journalInode && !(incompat & INCOMPAT.journalDevice) && journalInode <= sb.getUint32(0x28, true)) {
    const at = (journalInode - 1) * inodeSize;
    const table = read(d0.getUint32(0x08, true) + d0.getUint32(0x28, true) * 2 ** 32 + Math.floor(at / BLOCK));
    const extents = table && view(table.subarray(at % BLOCK + 0x28, at % BLOCK + 0x28 + 60));
    if (extents && extents.getUint16(0, true) === 0xf30a && extents.getUint16(2, true) === 1 && extents.getUint16(6, true) === 0 && extents.getUint32(12, true) === 0) {
      const length = extents.getUint16(16, true), start = extents.getUint32(20, true) + extents.getUint16(18, true) * 2 ** 32;
      const head = read(start);
      const journal = head && view(head);
      if (length <= 32768 && journal && journal.getUint32(0) === 0xc03b3998 && journal.getUint32(0x1c) === 0) {
        for (let i = 1; i < length; i++) if (read(start + i)) stale.push(start + i);
      }
    }
  }
  return { stale, reason: "" };
}
