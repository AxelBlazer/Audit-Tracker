// A minimal, dependency-free ZIP (PKZIP) writer built on Node's built-in
// zlib (deflate + crc32) - no external package required, specifically so
// this never repeats the dependency/audit-vulnerability trouble that came
// up with a previous library used for exports. Supports exactly what the
// exports in this app need: a flat or nested set of named files (folders
// are implied by "/" in a file's path, same as any normal zip), each
// either compressed (deflate) or stored as-is.
//
// Usage:
//   const zip = new ZipWriter();
//   zip.addFile('summary.csv', Buffer.from('a,b,c'));
//   zip.addFile('Some Bank/Reports/file.pdf', pdfBuffer);
//   const buffer = zip.toBuffer();

const zlib = require('zlib');

function dosDateTime(date) {
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0xf) << 5) | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

class ZipWriter {
  constructor() {
    this.entries = [];
  }

  // name: entry path inside the zip, using "/" as the folder separator
  // (e.g. "Some Bank/Reports/file.pdf"). content: a Buffer.
  addFile(name, content, date) {
    const normalized = String(name).replace(/\\/g, '/').replace(/^\/+/, '');
    this.entries.push({ name: normalized, content, date: date || new Date() });
  }

  toBuffer() {
    const localChunks = [];
    const centralChunks = [];
    let offset = 0;

    for (const entry of this.entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8');
      const crc = zlib.crc32(entry.content) >>> 0;
      const compressed = zlib.deflateRawSync(entry.content, { level: 6 });
      // Only use the compressed form if it's actually smaller - small or
      // incompressible content (already-compressed PDFs/images/archives)
      // sometimes grows slightly under deflate, so store it raw instead.
      const useStore = compressed.length >= entry.content.length;
      const method = useStore ? 0 : 8; // 0 = stored, 8 = deflate
      const data = useStore ? entry.content : compressed;
      const { dosTime, dosDate } = dosDateTime(entry.date);
      // UTF-8 filenames flag (bit 11, 0x0800) so non-ASCII bank/file names
      // extract correctly on any OS.
      const flags = 0x0800;

      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4);           // version needed
      localHeader.writeUInt16LE(flags, 6);
      localHeader.writeUInt16LE(method, 8);
      localHeader.writeUInt16LE(dosTime, 10);
      localHeader.writeUInt16LE(dosDate, 12);
      localHeader.writeUInt32LE(crc, 14);
      localHeader.writeUInt32LE(data.length, 18);
      localHeader.writeUInt32LE(entry.content.length, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localHeader.writeUInt16LE(0, 28);           // extra field length

      localChunks.push(localHeader, nameBuf, data);

      const centralHeader = Buffer.alloc(46);
      centralHeader.writeUInt32LE(0x02014b50, 0);
      centralHeader.writeUInt16LE(20, 4);          // version made by
      centralHeader.writeUInt16LE(20, 6);          // version needed
      centralHeader.writeUInt16LE(flags, 8);
      centralHeader.writeUInt16LE(method, 10);
      centralHeader.writeUInt16LE(dosTime, 12);
      centralHeader.writeUInt16LE(dosDate, 14);
      centralHeader.writeUInt32LE(crc, 16);
      centralHeader.writeUInt32LE(data.length, 20);
      centralHeader.writeUInt32LE(entry.content.length, 24);
      centralHeader.writeUInt16LE(nameBuf.length, 28);
      centralHeader.writeUInt16LE(0, 30);          // extra field length
      centralHeader.writeUInt16LE(0, 32);          // comment length
      centralHeader.writeUInt16LE(0, 34);          // disk number start
      centralHeader.writeUInt16LE(0, 36);          // internal attrs
      centralHeader.writeUInt32LE(0, 38);          // external attrs
      centralHeader.writeUInt32LE(offset, 42);     // local header offset

      centralChunks.push(centralHeader, nameBuf);

      offset += localHeader.length + nameBuf.length + data.length;
    }

    const centralDirStart = offset;
    const centralDirBuf = Buffer.concat(centralChunks);

    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);                       // disk number
    end.writeUInt16LE(0, 6);                       // disk with central dir
    end.writeUInt16LE(this.entries.length, 8);      // entries on this disk
    end.writeUInt16LE(this.entries.length, 10);     // total entries
    end.writeUInt32LE(centralDirBuf.length, 12);    // central dir size
    end.writeUInt32LE(centralDirStart, 16);         // central dir offset
    end.writeUInt16LE(0, 20);                       // comment length

    return Buffer.concat([...localChunks, centralDirBuf, end]);
  }
}

module.exports = ZipWriter;
