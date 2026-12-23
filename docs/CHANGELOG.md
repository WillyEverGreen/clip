# 📋 Clip — Engineering Changelog & Fix Archive

This document serves as a permanent reference archive of all architectural updates, bug fixes, rendering upgrades, and typography enhancements across the Clip codebase.

---

## 🗓️ December 2026: Full feature audit

**Security and privacy**
* Anyone could delete the files of any clip through the Live Pad delete routes, without the edit code. Those routes now only delete files uploaded to the pad.
* Removing the first file of a clip left it downloadable at `/f/<slug>`. It is now gone at once.
* Deleting a clip (or letting it expire) left its text readable in the Live Pad copy made when somebody opened `/live/<slug>`. An untouched copy now goes with the clip; a pad people worked in stays.
* Edit codes and room passwords could be guessed without limit. Now 20 tries per 2 minutes per network (for rooms only wrong tries count).
* A locked but empty pad accepted text from anybody. Files shared from a phone into a locked pad were stored unencrypted.
* Uploaded HTML and SVG are only served as downloads; lookalike origins such as `localhost.evil.com` are refused; the admin key is no longer put in links.

**Data loss**
* A refused edit (wrong file type, too large) had already deleted the existing files. Everything is now checked before anything is deleted.
* Two different files with the same name and size: the second was silently dropped. Empty files too.
* Saving a pad skipped files it could not read and still reported success. It now stops and says which file.
* Editing a files-only clip cut its lifetime to 2 hours. It now keeps its expiry.

**Broken features**
* Text over about 125 KB could not be password-locked (stack overflow).
* The upload commands shown under Terminal CLI did not work: text gave a server error, and the 302 on `/api/*` turned uploads into reads. Fixed in the worker, in the commands and in `_redirects` (307).
* Most MP4 files (any with a first box that is not 24 or 28 bytes) were refused as "type does not match".
* `/r/<slug>` returned the attached file instead of the text, and "expired" once the files were gone.
* PDF previews, video seeking (byte ranges), non-English file names in zips, JSON arrays in code blocks (rendered as math), and an unsupported `ttl` (silently kept the clip forever, now refused with `invalid_ttl`).
* Files were uploaded twice in every form, doubling upload time.
* Analytics kept raw views forever; days older than 30 are now summed up and deleted by the scheduled job.

**Live Pad passwords**
* Setting or changing a password signed every connection out without telling anyone: everything typed afterwards, even by the person who set it, was lost. Everyone who knows the password now stays connected; others get the unlock screen.
* Files are moved to the new password (or unlocked when the pad is made public). They used to stay locked with the old one. The same goes for hosting a locked clip as a pad with a different password.
* The room password is no longer sent to the server, only proof of it. The ZIP of a locked pad, which never worked, is now built in the browser.
* Text over 2 MB is stored in pieces, below Cloudflare's limit for one stored value.

**Dependencies:** hono, dompurify and react-router updated; no known advisories in anything shipped.

**Tests:** `test-audit.mjs`, `e2e-audit.mjs` and `e2e-audit-browser.mjs`; see `docs/TESTING.md`.

---

## 🗓️ October 2026: Any number of files, up to 500 MB per link

* **One flow:** the File tab takes any number of files, up to 500 MB in total, on your own custom URL with your edit code. There is no separate "large file" path and no 25 MB rule visible to users.
* **Where they go:** small sets (each file up to 25 MB, 50 MB in total) stay in Workers KV with previews and password lock. Bigger sets go straight from the browser to a private Backblaze B2 bucket, each file its own object, four uploads at a time, files over 100 MB in parts. Nothing is zipped.
* **Later changes:** the owner can add more files to the same link, or remove some, from the editor.
* **Downloads:** each file has its own Download button; Download all packs them into one zip in the browser. `/f/<slug>` redirects to the first file.
* **Lifetime:** files are deleted 2 hours after upload (was 48 hours), by a 10-minute cron job and when read; deleting a clip deletes its files at once. Deletes remove every stored version.
* **Details and setup:** `docs/LARGE_FILES.md`.

---

## 🗓️ October 2026: Clip Beam sessions, resilience and a Live Pad style UI

* **Connect once, keep sending:** a Beam is now a connection that stays open. The sender can keep adding files; the receiver decides per file (Accept / Decline) or turns on Accept all (one folder, duplicates renamed); either side can end the connection or cancel just one file. Browsers without a folder picker download automatically; files over 2 GB are refused up front there.
* **Resilience:** heartbeat over the direct channel, ICE restart on a flaky path, signalling drops no longer interrupt a live transfer, automatic reconnect with Reconnect buttons on both sides, screen wake lock, history preserved when a receiver returns.
* **TURN (optional):** `/api/beam/ice` hands out Cloudflare TURN credentials when a key is configured, with a safe STUN fallback.
* **UI:** Beam now uses the same shell as Live Pad (top bar, status chip, full-width card with bordered panels, Send / Receive toggle) and the home page has a Beam tab.
* **Audit follow-ups:** guard test so every protocol message is both sent and handled, stale resume records are pruned on save, Pages deploys with the same wrangler as the worker, lobby privacy trade-offs documented.
* **Tests:** the Beam browser suite was rewritten for the session flow (about 60 checks).

---

## 🗓️ October 2026: Clip Beam (peer-to-peer file transfer)

* **New `/beam` page:** send a file of any size straight to another browser. The sender gets a 6-digit PIN (and QR code); the receiver enters it, accepts, picks where to save, and the file streams disk to disk over an RTCDataChannel.
* **Worker:** `GET /api/beam/ws` plus a new `BeamRoom` Durable Object (migration `v2`, `new_sqlite_classes`) that only relays the file offer, SDP and ICE between browsers. Server-picked PINs, up to 8 receivers per room, role-checked messages with server-set sender ids, 40 joins / 2 min / IP, 10-minute idle expiry. `ClipRoom` is untouched.
* **Transfer:** `File.stream()` sender with DataChannel backpressure plus a 32 MB receiver ack window; receiver writes through the File System Access API (download fallback up to 2 GB elsewhere); SHA-256 (hash-wasm) on both ends, partial files discarded on mismatch, cancel or disconnect.
* **Many receivers, cute names:** one sender can send to up to 8 receivers at once (own connection, progress and hash check each); everyone gets a Live Pad style name and colour dot.
* **Live speed and time left:** sliding-window speed and a self-correcting countdown that starts at the first byte (median error 4 to 12% on a real 200 MB transfer).
* **Nearby radar:** receivers can opt in ("Show me to nearby senders", off by default) and appear on a radar for senders on the same network; the sender taps one or several people and sends a request they can Accept, Decline or Block. New `BeamLobby` Durable Object (migration `v3`) grouped by public IP; senders are never visible and receivers never see each other.
* **Reconnect and resume:** a dropped connection no longer restarts the transfer. The receiver keeps the partial file (committed to disk, with checkpoints every 128 MB / 10%) plus its saved SHA-256 state, shows a Reconnect button and retries by itself, and the sender continues from the saved byte. The sender's own dropped connection holds its room for 10 minutes and reconnects with a token. Unfinished downloads are listed on `/beam` after a reload (Chrome, Edge). Firefox and Safari resume only while the page stays open.
* **Tests:** `scripts/test-beam.mjs` (in `npm test`), `scripts/e2e-beam-signal.mjs` (in `test:e2e`), `scripts/e2e-beam-browser.mjs` (in `test:browser`); `npm run test:beam` runs all three.
* **Docs:** [`docs/CLIP_BEAM_ARCHITECTURE.md`](CLIP_BEAM_ARCHITECTURE.md).

---

## 🗓️ October 2026 — Hybrid Large File Transfer Architecture (Clip Beam & Vault Spec)

### 1. 🚀 Tri-Tier Hybrid Large File Transfer Plan
* **Architecture Specification:** Created comprehensive engineering specification [`docs/HYBRID_LARGE_FILE_TRANSFER_SPEC.md`](HYBRID_LARGE_FILE_TRANSFER_SPEC.md) detailing superfast file transfers from **100 MB to 100 GB+**.
* **Tier 1 (Instant KV):** Cloudflare KV for sub-50ms text, pastes, and attachments < 25 MB.
* **Tier 2 (Clip Vault / Cloudflare R2):** S3 multipart presigned direct-to-R2 uploads with zero egress fees for persistent 25 MB – 5 GB files.
* **Tier 3 (Clip Beam / WebRTC P2P):** Pure browser-to-browser disk-to-disk streaming via WebRTC DataChannels using `File.stream()` on sender and Chromium **File System Access API** (`window.showSaveFilePicker()`) on receiver.
* **Zero RAM Crashes:** Capped at < 35 MB browser memory overhead even when transferring 100 GB datasets.
* **Smart File Router:** Automatic detection of file size recommending instant KV, asynchronous Vault, or line-speed Beam.

---

## 🗓️ October 2026 — Admin Panel Live Pad Tracking, Expiration Monitor & Room Lifecycle Controls

### 1. ⚡ Dedicated Admin "Active Live Pads" Dashboard
* **Feature:** Added a dedicated **Active Live Pads** section in the Admin Dashboard with segmented switcher tabs (`[ Clips & Files ]` and `[ Active Live Pads ]`).
* **Real-Time Live Discovery:** Lists all active Live Pad rooms across Cloudflare KV (`live_room:*` index) and queries authoritative real-time state directly from Durable Objects (`ClipRoom`).
* **Authoritative Expiration Timestamps (`expiresAt`):**
  - Displays dynamic real-time countdown (`<Countdown expiresAt={room.expiresAt} />`) with color-coded urgency styling (<1h red, <6h amber, normal emerald).
  - Shows exact absolute expiration date/time (`Actual Expiry: DD MMM YYYY HH:mm GMT±X`).
  - Clarifies the 24-hour rolling inactivity expiration model (timer renews when users type or upload files).
* **Online Peer Tracking:** Real-time indicator of connected WebSocket peers (`🟢 N online now` with animated pulse glow).
* **Attached Live Files & Storage:** Reports file counts and total byte volume uploaded per active room.
* **Room Inspection & Remote Termination:**
  - **Inspect Modal:** Detailed view of room timestamps (Created At, Last Activity, Exact Expiration, Connected Peers).
  - **Zero-Knowledge Security Enforcement:** Password-protected / encrypted Live Pads display a `🔒 Protected` badge and hide private text/files from server and admin inspection, keeping Zero-Knowledge guarantees intact.
  - **Remote Termination:** Admin can terminate a live room immediately (`DELETE /api/admin/live/:slug`), closing all connected WebSockets and permanently purging attached files from Cloudflare KV and DO storage.

---

## 🗓️ October 2026 — Universal Media & Document Viewer, Client-Side ZIP Inspector & Zero-Knowledge Encryption Expansion

### 1. 🎬 Universal High-Quality File Previewer (`FilePreviewModal`)
* **Feature:** Built a unified, responsive media and document preview modal for both **LivePad** (`/live/:slug`) and **Static URL Pastes** (`/:slug`).
* **Cinematic Video Player:** Generous player container (`maxWidth: 1240px`, up to `100vw` in fullscreen/theater mode) up to `86vh / 94vh` height with native controls, picture-in-picture, and duration/resolution tags. No cramped or tiny boxes.
* **High-Res Image Lightbox:** Crisp uncompressed rendering (`image-rendering: auto`), 25% to 500% zoom controls, 90° rotation, mouse wheel zoom, drag-to-pan when zoomed in, and natural pixel dimension badges (`width × height px`).
* **Interactive Code & Text Viewer:** Monospace typography with line numbers gutter, Prism syntax highlighting across 30+ languages, word-wrap toggle, in-file search, and 1-click clipboard copy.
* **Audio & PDF Players:** Sleek dark audio card with waveform badge, and full-height embedded PDF frame with quick "Open in new tab" fallback.
* **Keyboard Navigation:** Cycle through all files in a paste or room using `ArrowLeft` / `ArrowRight` or floating chevrons; `Escape` to close.

### 2. 🗜️ Client-Side ZIP Archive Inspector
* **Feature:** Interactive ZIP archive explorer powered by `fflate` in client memory.
* **Capability:** Users can click on `.zip` attachments to inspect the complete archive manifest, folder structure, file counts, and uncompressed sizes with a live search filter.
* **Individual Extraction:** Users can extract and download individual files directly from within the ZIP archive without downloading the full package.

### 3. 🔐 Zero-Knowledge Binary File Encryption Expansion
* **Edit Mode Client-Side Encryption:** Newly added files in `EditPage.tsx` are encrypted client-side with AES-256-GCM before upload when the paste is password-protected.
* **Worker-Side ENC1 Decryption for Downloads & ZIPs:** Cloudflare Worker can decrypt `ENC1` files on-the-fly when provided a valid decryption password via `x-pass` or `?pass=`, enabling direct CLI downloads and complete decrypted ZIP bundle archives.
* **In-Memory Preview Decryption:** `ViewPage.tsx` decrypts `ENC1` files directly in memory via `decryptFileBuffer` so password-protected images, videos, audio, code, and zip archives can be viewed seamlessly in the previewer.

### 4. ⏳ Decoupled File Expiration & Storage Management
* **Separation of Concerns:** Entry expiration and file attachment expiration are completely decoupled.
* **Auto-Purge:** Permanent text pastes now cleanly purge attached files after 48 hours for storage efficiency while preserving permanent text forever.

### 5. 📊 Real-Time View Tracking & ETag Cache Fixes
* **Isolated KV Metrics:** View tracking stored atomically in `views:${slug}` without corrupting or mutating core entry documents.
* **Cache Integrity:** Active page visits increment view counters, while background SSE polling and ETag 304 revalidations are ignored.
* **Admin Dashboard:** Dynamic view counts enriched in real time.

---

## 🗓️ September 27, 2026 — Live Pad, Real-Time Sync, Zero-Scroll Monochrome UI & Full SEO Suite

### 1. ⚡ Live Pad Real-Time Sync (`/live/:slug`)
* **Feature:** Introduced collaborative live typing and file drop rooms.
* **Architecture:**
  * Backed by Cloudflare Durable Objects (`ClipRoom`) with in-memory and SQLite state persistence.
  * Real-time WebSocket sync between all connected devices with automatic peer count broadcasts and ping-pong keepalives.
  * Unsent local edits are safely tracked across network reconnections to prevent server snapshot overwrites.
  * Selection and cursor position are preserved across incoming remote edits to avoid cursor jumping.

### 2. 📱 Phone Pair via QR Code
* **Feature:** Instant cross-device collaboration using camera-scanned QR codes.
* **Implementation:** Integrated lightweight dynamic QR generator modal with 1-click clipboard URL copying.

### 3. 🖼️ Direct Clipboard & Drag-and-Drop Sharing
* **Feature:** Users can paste images directly from their system clipboard (<kbd>Ctrl+V</kbd> / <kbd>Cmd+V</kbd>) or drag files anywhere on the browser window.
* **Handling:** Automatic file renaming for unnamed clipboard screenshots, live upload progress bars, and support for up to 25 MB per file.

### 4. 🖥️ Zero-Scroll Viewport Layout & Mobile Tabs
* **Design Enhancement:** Workspaces dynamically fit 100% of the viewport height with zero vertical page scrolling on desktop displays.
* **Mobile Adaptation:** Side-by-side desktop panels automatically collapse into responsive `[ Editor ]` / `[ Files ]` segmented tabs on narrow mobile screens.

### 5. 🎨 Pure Monochrome Design System
* **Aesthetic Overhaul:** Fully transitioned to a strict black & white palette (`#000000`, `#050505`, `#141414`, `#262626`, `#ffffff`).
* **Iconography:** Replaced all emojis across the application with crisp Lucide vector icons (`<Zap />`, `<Upload />`, `<Lock />`, `<Folder />`, `<Check />`, `<AlertTriangle />`).

### 6. 🌐 Comprehensive Search Engine Optimization (SEO)
* **Structured Data:** Added Schema.org `WebApplication` and `FAQPage` rich snippets for Google SERP expandable accordions.
* **Metadata & Social:** Configured dynamic page title management via `useSeo`, comprehensive OpenGraph tags, Twitter `summary_large_image` cards, and canonical URLs.
* **Crawler Discovery:** Created valid `robots.txt` and `sitemap.xml` in `frontend/public/` for automated search engine bot discovery.

---

## 🗓️ August 28, 2026 — Typography, Code Blocks, Spacing & Markdown Enhancements

### 1. 🔤 Code Font & Typography Upgrade
* **Issue:** Code blocks rendered with a hollow/wireframe "outline" effect and lacked proper developer coding fonts.
* **Root Cause:**
  * `MarkdownRenderer.tsx` was importing Prism's light-mode default stylesheet (`prismjs/themes/prism.css`), which had `color: black;` and `text-shadow: 0 1px white;`. Against the dark `#09090b` background, non-keyword tokens (identifiers like `name`, `user`, `age`) became pitch-black with a 1px white drop shadow, producing a hollow wireframe appearance.
  * Monospace fonts relied on generic `monospace` without Google Font links in `index.html`.
* **Fix Applied:**
  * Switched Prism theme to `prismjs/themes/prism-tomorrow.css` and added explicit dark-theme overrides (`text-shadow: none !important; color: #e4e4e7 !important;`).
  * Imported **JetBrains Mono** and **Fira Code** with ligatures enabled (`font-feature-settings: "liga" 1, "calt" 1; font-variant-ligatures: normal;`).
  * Added Google Font `<link>` preconnects and stylesheet tags in `index.html` to eliminate FOUT and guarantee instant font delivery.
  * Added fallback font stack: `'JetBrains Mono', 'Fira Code', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace`.

---

### 2. 📐 Code Block Padding & Edge Spacing
* **Issue:** Code block text touched the left and top borders with 0px spacing.
* **Root Cause:**
  * The CSS rule `.markdown-body pre[class*="language-"]` was grouped with inline code reset rules and had `padding: 0 !important;`. This inadvertently stripped all padding from the `<pre class="language-*">` container.
* **Fix Applied:**
  * Separated `pre` container styling from `code` element styling.
  * Configured generous, balanced padding on all code blocks: `padding: 1.25rem 1.5rem !important;` and header padding `0.5rem 1rem`.
  * Set `display: block; padding: 0 !important;` on the inner `<code>` element, allowing `<pre>` to govern comfortable inner boundaries.

---

### 3. 📋 Code Block Copy-to-Clipboard Button
* **Feature:** Added a dedicated **Copy** button in the header of every fenced code block.
* **Implementation Details:**
  * Updated `renderer.code` in `MarkdownRenderer.tsx` to generate an interactive header with language badge (`TYPESCRIPT`, `PYTHON`, `RUST`, etc.) on the left and a copy button on the right.
  * Implemented clipboard helper with modern `navigator.clipboard.writeText` and a hidden textarea `document.execCommand('copy')` fallback for non-HTTPS / restricted contexts.
  * Added real-time visual feedback: button displays a green checkmark + **"Copied!"** for 2 seconds before reverting to **"Copy"**.
  * Updated DOMPurify allowlist (`ADD_TAGS`: `button`, `rect`, `polyline`; `ADD_ATTR`: `stroke-width`, `viewBox`, `aria-label`, `type`) so SVG icons and buttons are safely preserved.

---

### 4. 🧮 KaTeX Multi-line Mathematics & Matrix Rendering
* **Issue:** Multi-line LaTeX matrix blocks (`\begin{matrix}`, `\begin{pmatrix}`, `\begin{bmatrix}`, `\begin{cases}`, `\begin{aligned}`) failed to parse when `breaks: true` was enabled in Marked.
* **Root Cause:** Marked's line-break parser inserted `<br>` HTML tags between LaTeX matrix rows, corrupting the KaTeX grammar parser.
* **Fix Applied:**
  * Implemented pre-normalization pipeline in `normalizeMathAndText()` inside `MarkdownRenderer.tsx`.
  * Flattened internal newlines of `$$...$$` blocks to space-separated single lines while preserving double backslashes `\\` for matrix row breaks.
  * Converted standard LaTeX delimiters `\[ ... \]` and `\( ... \)` to KaTeX standard `$$` and `$` delimiters.

---

### 5. ☑️ GFM Task List Checkboxes
* **Issue:** GFM checkboxes (`- [x]` / `- [ ]`) rendered as circular bullet points instead of interactive checkboxes.
* **Root Cause:** DOMPurify had `'input'` in `FORBID_TAGS`.
* **Fix Applied:**
  * Removed `'input'` from `FORBID_TAGS` and added `'input'` to `ADD_TAGS` with `checked` and `disabled` in `ADD_ATTR`.
  * Checkboxes now render cleanly with custom accent colors.

---

### 6. 🛡️ XSS Sanitization & Generic Types
* **Implementation:**
  * Generic programming types (e.g. `List<String>`, `Map<K, V>`, `<slug>`) are safely escaped in custom `renderer.html` without breaking layout or getting stripped.
  * Raw `<script>`, `<iframe>`, `<object>`, and `javascript:` URLs are strictly neutralized by DOMPurify before DOM injection.

---

## 🧪 Comprehensive Verification Summary

| Category | Status | Verified Behavior |
| :--- | :---: | :--- |
| **Fonts & Typography** | ✅ Passed | JetBrains Mono / Fira Code render crisp glyphs with ligatures |
| **Code Block Padding** | ✅ Passed | Generous `1.25rem 1.5rem` internal margin & padding |
| **Code Block Copy Button** | ✅ Passed | 1-click clipboard copy with 2s "Copied!" feedback & fallback |
| **KaTeX Formulas & Matrices** | ✅ Passed | Full support for pmatrix, bmatrix, cases, aligned, and integrals |
| **GFM Task Checkboxes** | ✅ Passed | Checked `[x]` and unchecked `[ ]` square checkboxes |
| **Tables & Alignment** | ✅ Passed | Left, center, right columns with embedded math & code |
| **Nested Quotes & Lists** | ✅ Passed | 3-level deep nesting with correct indentation |
| **Security / XSS** | ✅ Passed | 0 script executions, 0 event handler leaks |
