/**
 * Magic byte (file signature) validation.
 * Cross-checks the browser-supplied Content-Type against actual file bytes.
 *
 * For unknown/unlisted types, we allow the upload (don't block).
 * For known types, the signatures must match.
 */

type Signature = number[]
/** Matches any byte. */
const ANY = -1
// A normal archive, an empty one, and the first part of a split one
const ZIP: Signature[] = [[0x50, 0x4B, 0x03, 0x04], [0x50, 0x4B, 0x05, 0x06], [0x50, 0x4B, 0x07, 0x08]]

const MAGIC: Record<string, Signature[]> = {
  'application/pdf':       [[0x25, 0x50, 0x44, 0x46]],          // %PDF
  'image/png':             [[0x89, 0x50, 0x4E, 0x47]],          // \x89PNG
  'image/jpeg':            [[0xFF, 0xD8, 0xFF]],
  'image/gif':             [[0x47, 0x49, 0x46, 0x38]],          // GIF8
  'image/webp':            [[0x52, 0x49, 0x46, 0x46]],          // RIFF
  'application/zip':       ZIP,
  'application/x-zip-compressed': ZIP,
  // "ftyp" after a 4-byte box length. The length varies by encoder (0x14 to 0x24 and up), so it is not checked.
  'video/mp4':             [[ANY, ANY, ANY, ANY, 0x66, 0x74, 0x79, 0x70]],
}

export async function validateMime(file: File): Promise<boolean> {
  // If file is 0 bytes (e.g. empty file, .gitkeep), allow it
  if (file.size === 0) return true

  const signatures = MAGIC[file.type]

  // Type not in our known list — allow it
  if (!signatures) return true

  try {
    const buf = await file.arrayBuffer()
    if (buf.byteLength < 4) return true // Too small for signature check
    const bytes = new Uint8Array(buf.slice(0, 8))
    return signatures.some(sig => sig.every((b, i) => b === ANY || bytes[i] === b))
  } catch {
    return true // Allow upload safely if buffer slicing throws error
  }
}

export const EXTENSION_MIME_MAP: Record<string, string> = {
  // Web & Code
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  scss: 'text/x-scss',
  sass: 'text/x-sass',
  less: 'text/x-less',
  js: 'application/javascript',
  mjs: 'application/javascript',
  cjs: 'application/javascript',
  jsx: 'text/jsx',
  ts: 'application/typescript',
  tsx: 'text/tsx',
  json: 'application/json',
  json5: 'application/json5',
  jsonc: 'application/json',
  wasm: 'application/wasm',
  vue: 'text/x-vue',
  svelte: 'text/x-svelte',
  astro: 'text/x-astro',

  // Programming languages
  py: 'text/x-python',
  pyw: 'text/x-python',
  pyi: 'text/x-python',
  rs: 'text/rust',
  go: 'text/x-go',
  c: 'text/x-c',
  h: 'text/x-c',
  cpp: 'text/x-c++',
  hpp: 'text/x-c++',
  cc: 'text/x-c++',
  cxx: 'text/x-c++',
  cs: 'text/x-csharp',
  java: 'text/x-java',
  kt: 'text/x-kotlin',
  kts: 'text/x-kotlin',
  swift: 'text/x-swift',
  rb: 'text/x-ruby',
  php: 'text/x-php',
  lua: 'text/x-lua',
  dart: 'text/x-dart',
  scala: 'text/x-scala',
  zig: 'text/x-zig',
  nim: 'text/x-nim',
  r: 'text/x-r',
  jl: 'text/x-julia',
  pl: 'text/x-perl',
  pm: 'text/x-perl',
  ex: 'text/x-elixir',
  exs: 'text/x-elixir',
  erl: 'text/x-erlang',
  clj: 'text/x-clojure',
  lisp: 'text/x-lisp',
  hs: 'text/x-haskell',

  // Shell & Scripts
  sh: 'application/x-sh',
  bash: 'application/x-sh',
  zsh: 'application/x-sh',
  fish: 'application/x-fish',
  bat: 'application/x-bat',
  cmd: 'application/x-bat',
  ps1: 'text/x-powershell',
  psm1: 'text/x-powershell',

  // Config & Data
  yaml: 'application/yaml',
  yml: 'application/yaml',
  toml: 'application/toml',
  xml: 'application/xml',
  ini: 'text/plain',
  conf: 'text/plain',
  cfg: 'text/plain',
  env: 'text/plain',
  properties: 'text/plain',
  sql: 'application/sql',
  prisma: 'text/plain',
  graphql: 'application/graphql',
  gql: 'application/graphql',

  // Plain Text & Documentation
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  mdx: 'text/mdx',
  rst: 'text/x-rst',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  diff: 'text/x-diff',
  patch: 'text/x-diff',

  // Images
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  psd: 'image/vnd.adobe.photoshop',
  ai: 'application/postscript',
  eps: 'application/postscript',

  // Audio
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
  m4a: 'audio/mp4',
  opus: 'audio/opus',
  weba: 'audio/webm',
  mid: 'audio/midi',
  midi: 'audio/midi',

  // Video
  mp4: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
  m4v: 'video/x-m4v',
  ogv: 'video/ogg',
  '3gp': 'video/3gpp',
  m2ts: 'video/mp2t',

  // Documents
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  epub: 'application/epub+zip',

  // Archives & Compressed
  zip: 'application/zip',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  tgz: 'application/gzip',
  bz2: 'application/x-bzip2',
  xz: 'application/x-xz',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  iso: 'application/x-iso9660-image',
  dmg: 'application/x-apple-diskimage',

  // Fonts
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  eot: 'application/vnd.ms-fontobject',

  // Binaries & Executables
  exe: 'application/vnd.microsoft.portable-executable',
  bin: 'application/octet-stream',
  dll: 'application/octet-stream',
  so: 'application/octet-stream',
  dylib: 'application/octet-stream',
  sqlite: 'application/x-sqlite3',
  sqlite3: 'application/x-sqlite3',
  db: 'application/x-sqlite3',
}

export function getMimeType(filename: string, fallbackMime?: string): string {
  if (fallbackMime && fallbackMime !== 'application/octet-stream' && fallbackMime !== '') {
    return fallbackMime
  }
  if (!filename) return fallbackMime || 'application/octet-stream'
  const clean = filename.split('?')[0].split('#')[0]
  const base = clean.split(/[/\\]/).pop() || ''
  if (base.startsWith('.') && !base.slice(1).includes('.')) {
    const ext = base.slice(1).toLowerCase()
    if (EXTENSION_MIME_MAP[ext]) return EXTENSION_MIME_MAP[ext]
  }
  const parts = base.split('.')
  if (parts.length > 1) {
    const ext = parts.pop()?.toLowerCase() || ''
    if (EXTENSION_MIME_MAP[ext]) return EXTENSION_MIME_MAP[ext]
  }
  return fallbackMime || 'application/octet-stream'
}

