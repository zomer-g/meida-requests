// Checks that an uploaded file's first bytes match its extension, so a program or script renamed
// to .pdf or .docx is refused. Only the file's header is read: archives (zip, and the Office and
// OpenDocument formats, which are zip files) are recognised by their signature and never opened.

export const SNIFF_BYTES = 4096;

const ascii = (b, from, to) => String.fromCharCode(...b.subarray(from, to));
const starts = (b, sig, at = 0) => sig.every((x, i) => b[at + i] === x);

const isZip = (b) => starts(b, [0x50, 0x4b, 0x03, 0x04]) || starts(b, [0x50, 0x4b, 0x05, 0x06]) || starts(b, [0x50, 0x4b, 0x07, 0x08]);
// OLE2 compound file: old Office formats, and password-protected docx/xlsx/pptx.
const isOle = (b) => starts(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const isRtf = (b) => ascii(b, 0, 5) === '{\\rtf';
const isPdf = (b) => ascii(b, 0, Math.min(b.length, 1024)).includes('%PDF-');

// Executables and scripts' binary cousins that must never pass as "text".
const isExecutable = (b) => starts(b, [0x4d, 0x5a]) // MZ: Windows .exe/.dll
  || starts(b, [0x7f, 0x45, 0x4c, 0x46]) // ELF
  || starts(b, [0xca, 0xfe, 0xba, 0xbe]) || starts(b, [0xcf, 0xfa, 0xed, 0xfe]) || starts(b, [0xce, 0xfa, 0xed, 0xfe]); // Mach-O

// Plain text: no NUL bytes, unless it is UTF-16 with a byte-order mark (Excel's "Unicode text").
const isText = (b) => !isExecutable(b) && (starts(b, [0xff, 0xfe]) || starts(b, [0xfe, 0xff]) || !b.includes(0));

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);
const isHeif = (b) => ascii(b, 4, 8) === 'ftyp' && HEIF_BRANDS.has(ascii(b, 8, 12));

const CHECKS = {
  pdf: isPdf,
  zip: isZip,
  docx: (b) => isZip(b) || isOle(b),
  xlsx: (b) => isZip(b) || isOle(b),
  pptx: (b) => isZip(b) || isOle(b),
  odt: isZip,
  ods: isZip,
  odp: isZip,
  // Old Office names are also used for RTF, HTML or tab-separated text that many systems export as .doc/.xls.
  doc: (b) => isOle(b) || isZip(b) || isRtf(b) || isText(b),
  xls: (b) => isOle(b) || isZip(b) || isText(b),
  ppt: (b) => isOle(b) || isZip(b),
  rtf: isRtf,
  png: (b) => starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpg: (b) => starts(b, [0xff, 0xd8, 0xff]),
  jpeg: (b) => starts(b, [0xff, 0xd8, 0xff]),
  gif: (b) => ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a',
  webp: (b) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP',
  heic: isHeif,
  csv: isText,
  txt: isText,
};

// ext: lower-case extension without the dot; head: the file's first SNIFF_BYTES bytes.
export function contentMatches(ext, head) {
  const check = CHECKS[ext];
  return !!check && head.length > 0 && check(head);
}
