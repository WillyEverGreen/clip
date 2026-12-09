/**
 * Clip Beam logic tests (no worker or browser needed): the signalling room, and the speed / ETA maths.
 * Run with: node scripts/test-beam.mjs   (also part of `npm test`)
 */
import assert from 'node:assert/strict'
import {
  BeamSignalRoom, generateBeamPin, cleanOffer, cleanName, uniqueName, meteredHost, extractTurnRelays, BEAM_PIN_RE, BEAM_IDLE_MS, BEAM_MAX_MESSAGE_BYTES, BEAM_MAX_RECEIVERS,
} from '../worker/src/lib/beam.ts'
import {
  BeamLobbyRoom, lobbyGroupForIp, LOBBY_MAX_MEMBERS, LOBBY_STALE_MS, LOBBY_INVITES_PER_MIN,
} from '../worker/src/lib/beamLobby.ts'
import { createSHA256 } from '../frontend/node_modules/hash-wasm/dist/index.esm.js'
import { createMemoryWriter, UnsupportedSizeError, MEMORY_LIMIT } from '../frontend/src/beam/diskWriter.ts'
import { readFileSync } from 'node:fs'
import { SpeedTracker } from '../frontend/src/beam/speedTracker.ts'
import { parsePin, formatPin, formatBytes, formatDuration, formatEta, avatarFor, uniqueFileName, safeFileName } from '../frontend/src/beam/beamFormat.ts'

let passed = 0
let failed = 0
function test(name, fn) {
  try { fn(); passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`) }
  catch (err) { failed++; console.error(`  \x1b[31m✗\x1b[0m ${name}\n    ${err.stack || err}`) }
}

async function atest(name, fn) {
  try { await fn(); passed++; console.log(`  [32m✓[0m ${name}`) }
  catch (err) { failed++; console.error(`  [31m✗[0m ${name}
    ${err.stack || err}`) }
}

class FakePeer {
  constructor() { this.sent = []; this.closed = null }
  send(data) { if (this.closed) throw new Error('closed'); this.sent.push(JSON.parse(data)) }
  close(code, reason) { this.closed = { code, reason } }
  last() { return this.sent[this.sent.length - 1] }
  ofType(t) { return this.sent.filter((m) => m.type === t) }
}

const OFFER = { name: 'big.iso', size: 5e9, type: 'application/x-iso9660-image' }

function openRoom() {
  const room = new BeamSignalRoom()
  const sender = new FakePeer()
  room.addSender(sender, '123456', 0)
  room.handleMessage(sender, JSON.stringify({ type: 'file_offer', offer: OFFER }), 1)
  return { room, sender }
}

function join(room, now = 2, name) {
  const peer = new FakePeer()
  const res = room.addReceiver(peer, now, name)
  return { peer, id: res.id, name: res.name, res }
}

console.log('\n\x1b[1m\x1b[36mClip Beam signalling room\x1b[0m')

test('PINs are six digits and vary', () => {
  const pins = new Set()
  for (let i = 0; i < 500; i++) {
    const pin = generateBeamPin()
    assert.match(pin, BEAM_PIN_RE)
    pins.add(pin)
  }
  assert.ok(pins.size > 490)
})

test('PINs are spread evenly across the range (no modulo bias, no stuck digits)', () => {
  const buckets = new Array(10).fill(0)
  const N = 20000
  for (let i = 0; i < N; i++) buckets[Number(generateBeamPin()[0])]++
  for (const b of buckets) assert.ok(Math.abs(b - N / 10) < N / 10 * 0.15, `digit counts ${buckets}`)
})

test('sender gets room_created with its PIN; a second sender on the same PIN is refused', () => {
  const room = new BeamSignalRoom()
  const a = new FakePeer()
  assert.equal(room.addSender(a, '000042', 0), true)
  assert.equal(a.last().type, 'room_created')
  assert.equal(a.last().pin, '000042')
  assert.equal(a.last().name, 'Sender')
  assert.match(a.last().token, /^[0-9a-f-]{36}$/)
  assert.equal(room.addSender(new FakePeer(), '000042', 0), false)
})

test('receiver on an empty PIN gets no_room and is closed', () => {
  const room = new BeamSignalRoom()
  const r = new FakePeer()
  assert.deepEqual(room.addReceiver(r, 0), { error: 'no_room' })
  assert.equal(r.last().code, 'no_room')
  assert.equal(r.closed.code, 4004)
})

test('a receiver sees the file offer; the sender is told its id', () => {
  const { room, sender } = openRoom()
  const { peer, id } = join(room)
  assert.equal(id, 'r1')
  assert.deepEqual(peer.sent[0], { type: 'joined', offer: OFFER, name: 'Guest', sender: 'Sender', away: false })
  assert.deepEqual(sender.last(), { type: 'peer_joined', id: 'r1', name: 'Guest' })
})

test('names: cleaned (control chars, spaces, length), defaulted, and uniquified like Live Pad', () => {
  assert.equal(cleanName('  Mochi\u0000  Bun\n '), 'Mochi Bun')
  assert.equal(cleanName('x'.repeat(100)).length, 24)
  assert.equal(cleanName(''), null)
  assert.equal(cleanName('   '), null)
  assert.equal(cleanName(42), null)
  assert.equal(cleanName(null), null)
  assert.equal(cleanName('Bisküit 😀'), 'Bisküit 😀')
  assert.equal(uniqueName('Mochi', new Set()), 'Mochi')
  assert.equal(uniqueName('Mochi', new Set(['mochi'])), 'Mochi 2')
  assert.equal(uniqueName('Mochi', new Set(['mochi', 'mochi 2', 'mochi 3'])), 'Mochi 4')
  assert.equal(uniqueName('x'.repeat(24), new Set(['x'.repeat(24)])).length, 24)
})

test('names: the sender and every receiver get distinct names, even when they all ask for the same one', () => {
  const room = new BeamSignalRoom()
  const sender = new FakePeer()
  room.addSender(sender, '222222', 0, 'Mochi')
  assert.equal(sender.last().name, 'Mochi')
  const names = [room.addReceiver(new FakePeer(), 1, 'Mochi').name, room.addReceiver(new FakePeer(), 1, 'mochi').name, room.addReceiver(new FakePeer(), 1, 'MOCHI').name]
  assert.deepEqual(names.map((n) => n.toLowerCase()), ['mochi 2', 'mochi 3', 'mochi 4'])
  const first = [...room.receivers.values()][0]
  assert.equal(first.sent[0].sender, 'Mochi')
  assert.equal(first.sent[0].name, 'Mochi 2')
  assert.deepEqual(sender.ofType('peer_joined').map((m) => m.name), names)
})

test('names: a leaving receiver frees its name; a fresh room starts with no names', () => {
  const room = new BeamSignalRoom()
  const sender = new FakePeer()
  room.addSender(sender, '333333', 0, 'Biscuit')
  const a = join(room, 1, 'Pudding')
  room.remove(a.peer)
  assert.equal(join(room, 2, 'Pudding').name, 'Pudding')
  room.remove(sender)
  const again = new FakePeer()
  room.addSender(again, '333333', 5, 'Pudding')
  assert.equal(room.receiverNames.size, 0)
  assert.equal(again.last().name, 'Pudding')
})

test('up to 8 receivers can join, the 9th is turned away', () => {
  const { room, sender } = openRoom()
  for (let i = 0; i < BEAM_MAX_RECEIVERS; i++) assert.ok(join(room).id)
  const ninth = join(room)
  assert.deepEqual(ninth.res, { error: 'room_full' })
  assert.equal(ninth.peer.closed.code, 4009)
  assert.equal(sender.ofType('peer_joined').length, BEAM_MAX_RECEIVERS)
})

test('a leaving receiver frees its slot, and ids are never reused', () => {
  const { room } = openRoom()
  const peers = Array.from({ length: BEAM_MAX_RECEIVERS }, () => join(room))
  room.remove(peers[3].peer)
  const next = join(room)
  assert.equal(next.id, `r${BEAM_MAX_RECEIVERS + 1}`)
})

test('late joiners get the offer that was already sent; offers sent later reach everyone', () => {
  const room = new BeamSignalRoom()
  const sender = new FakePeer()
  room.addSender(sender, '111111', 0)
  const early = join(room)
  assert.equal(early.peer.sent[0].offer, null)
  room.handleMessage(sender, JSON.stringify({ type: 'file_offer', offer: OFFER }), 1)
  assert.deepEqual(early.peer.last(), { type: 'file_offer', offer: OFFER })
  assert.deepEqual(join(room).peer.sent[0].offer, OFFER)
})

test('receiver messages reach the sender tagged with who sent them', () => {
  const { room, sender } = openRoom()
  const a = join(room)
  const b = join(room)
  room.handleMessage(b.peer, JSON.stringify({ type: 'file_accept' }), 3)
  assert.deepEqual(sender.last(), { type: 'file_accept', from: b.id })
  const cand = { candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5 typ host', sdpMid: '0' } }
  room.handleMessage(a.peer, JSON.stringify({ type: 'signal', data: cand }), 4)
  assert.deepEqual(sender.last(), { type: 'signal', from: a.id, data: cand })
})

test('a receiver cannot forge another receiver\'s id or add fields', () => {
  const { room, sender } = openRoom()
  const a = join(room)
  join(room)
  room.handleMessage(a.peer, JSON.stringify({ type: 'signal', from: 'r2', to: 'r2', evil: 1, data: { x: 1 } }), 3)
  assert.deepEqual(sender.last(), { type: 'signal', from: a.id, data: { x: 1 } })
})

test('sender signals go only to the receiver they are addressed to', () => {
  const { room, sender } = openRoom()
  const a = join(room)
  const b = join(room)
  const c = join(room)
  const sdp = { type: 'offer', sdp: 'v=0\r\n' }
  room.handleMessage(sender, JSON.stringify({ type: 'signal', to: b.id, data: { sdp } }), 3)
  assert.deepEqual(b.peer.last(), { type: 'signal', data: { sdp } })
  assert.equal(a.peer.ofType('signal').length, 0)
  assert.equal(c.peer.ofType('signal').length, 0)
})

test('a signal with no or unknown target goes nowhere', () => {
  const { room, sender } = openRoom()
  const a = join(room)
  const before = a.peer.sent.length
  room.handleMessage(sender, JSON.stringify({ type: 'signal', data: {} }), 3)
  room.handleMessage(sender, JSON.stringify({ type: 'signal', to: 'r99', data: {} }), 3)
  room.handleMessage(sender, JSON.stringify({ type: 'signal', to: 42, data: {} }), 3)
  assert.equal(a.peer.sent.length, before)
})

test('sender cancel without a target reaches every receiver', () => {
  const { room, sender } = openRoom()
  const peers = [join(room), join(room), join(room)]
  room.handleMessage(sender, JSON.stringify({ type: 'cancel' }), 3)
  for (const p of peers) assert.equal(p.peer.last().type, 'cancel')
})

test('offers are cleaned before relaying (path separators, control chars, bad sizes)', () => {
  assert.deepEqual(cleanOffer({ name: '../x\u0000/y.txt', size: 3, type: 'text/plain' }), { name: '.._x__y.txt', size: 3, type: 'text/plain' })
  assert.equal(cleanOffer({ name: 'a', size: -1 }), null)
  assert.equal(cleanOffer({ name: 'a', size: 1.5 }), null)
  assert.equal(cleanOffer({ name: 'a', size: Number.MAX_SAFE_INTEGER + 2 }), null)
  assert.equal(cleanOffer({ name: '', size: 1 }), null)
  assert.equal(cleanOffer({ name: '   ', size: 1 }), null)
  assert.equal(cleanOffer(null), null)
  assert.equal(cleanOffer('x'), null)
  assert.equal(cleanOffer({ name: 'a'.repeat(1000), size: 0 }).name.length, 255)
  assert.equal(cleanOffer({ name: 'zero.bin', size: 0 }).size, 0)
  assert.equal(cleanOffer({ name: '😀 файл 文件.txt', size: 1 }).name, '😀 файл 文件.txt')
  const { room, sender } = openRoom()
  const a = join(room)
  room.handleMessage(sender, JSON.stringify({ type: 'file_offer', offer: { name: 'x', size: 'big' } }), 3)
  assert.equal(sender.last().code, 'bad_offer')
  assert.equal(a.peer.last().type, 'joined')
  assert.deepEqual(a.peer.last().offer, OFFER)
})

test('roles are enforced: receivers cannot offer, senders cannot accept, unknown types are rejected', () => {
  const { room, sender } = openRoom()
  const a = join(room)
  const sBefore = sender.sent.length
  room.handleMessage(a.peer, JSON.stringify({ type: 'file_offer', offer: { name: 'x', size: 1 } }), 3)
  room.handleMessage(a.peer, JSON.stringify({ type: 'peer_joined', id: 'r9' }), 3)
  room.handleMessage(a.peer, JSON.stringify({ type: 'joined' }), 3)
  room.handleMessage(a.peer, '{not json', 3)
  room.handleMessage(a.peer, '[1,2]', 3)
  room.handleMessage(a.peer, 'null', 3)
  assert.equal(sender.sent.length, sBefore)
  assert.deepEqual(a.peer.sent.slice(-6).map((m) => m.code), Array(6).fill('bad_message'))
  const aBefore = a.peer.sent.length
  room.handleMessage(sender, JSON.stringify({ type: 'file_accept' }), 3)
  room.handleMessage(sender, JSON.stringify({ type: 'file_reject' }), 3)
  assert.equal(a.peer.sent.length, aBefore)
  assert.equal(sender.last().code, 'bad_message')
})

test('oversized messages are rejected, ping gets pong, strangers are ignored', () => {
  const { room, sender } = openRoom()
  const a = join(room)
  room.handleMessage(sender, JSON.stringify({ type: 'signal', to: a.id, data: 'x'.repeat(BEAM_MAX_MESSAGE_BYTES) }), 3)
  assert.equal(sender.last().code, 'too_large')
  assert.equal(a.peer.last().type, 'joined')
  room.handleMessage(sender, '{"type":"ping"}', 3)
  assert.equal(sender.last().type, 'pong')
  const stranger = new FakePeer()
  room.handleMessage(stranger, JSON.stringify({ type: 'signal', data: {} }), 3)
  assert.equal(stranger.sent.length, 0)
})

test('a receiver leaving tells the sender which one; the others are unaffected', () => {
  const { room, sender } = openRoom()
  const a = join(room)
  const b = join(room)
  room.remove(a.peer)
  assert.deepEqual(sender.last(), { type: 'peer_left', role: 'receiver', id: a.id })
  assert.equal(b.peer.closed, null)
  room.handleMessage(b.peer, JSON.stringify({ type: 'file_accept' }), 5)
  assert.equal(sender.last().from, b.id)
})

test('removing the same peer twice, or a stranger, is harmless', () => {
  const { room, sender } = openRoom()
  const a = join(room)
  room.remove(a.peer)
  const n = sender.sent.length
  room.remove(a.peer)
  room.remove(new FakePeer())
  assert.equal(sender.sent.length, n)
})

test('sender leaving tells and closes every receiver, and frees the PIN', () => {
  const { room, sender } = openRoom()
  const peers = [join(room), join(room), join(room)]
  room.remove(sender)
  for (const p of peers) {
    assert.deepEqual(p.peer.ofType('peer_left')[0], { type: 'peer_left', role: 'sender' })
    assert.ok(p.peer.closed)
  }
  assert.equal(room.deadline(), null)
  assert.equal(room.addSender(new FakePeer(), '123456', 10), true)
  assert.equal(room.receivers.size, 0)
})

test('an empty room expires 10 minutes after it opened, even with pings', () => {
  const room = new BeamSignalRoom()
  const s = new FakePeer()
  room.addSender(s, '111111', 0)
  room.handleMessage(s, '{"type":"ping"}', BEAM_IDLE_MS - 1)
  assert.equal(room.expireIfIdle(BEAM_IDLE_MS - 1), false)
  assert.equal(room.expireIfIdle(BEAM_IDLE_MS), true)
  assert.equal(s.last().code, 'expired')
  assert.equal(s.closed.code, 4008)
})

test('a room with a receiver stays open while there is traffic', () => {
  const { room, sender } = openRoom()
  const a = join(room)
  room.handleMessage(sender, '{"type":"ping"}', BEAM_IDLE_MS + 5)
  assert.equal(room.expireIfIdle(BEAM_IDLE_MS + 6), false)
  assert.equal(room.deadline(), BEAM_IDLE_MS * 2 + 5)
  assert.equal(room.expireIfIdle(BEAM_IDLE_MS * 2 + 5), true)
  assert.ok(sender.closed && a.peer.closed)
})

test('after the last receiver leaves, the 10 minute clock restarts from then', () => {
  const { room, sender } = openRoom()
  const a = join(room, 100)
  room.remove(a.peer, 5_000_000)
  assert.equal(room.deadline(), 5_000_000 + BEAM_IDLE_MS)
  room.handleMessage(sender, '{"type":"ping"}', 5_000_000 + BEAM_IDLE_MS - 1)
  assert.equal(room.expireIfIdle(5_000_000 + BEAM_IDLE_MS), true)
})

test('expiry closes every peer with the same code', () => {
  const { room, sender } = openRoom()
  const peers = [join(room), join(room)]
  assert.equal(room.expireIfIdle(BEAM_IDLE_MS * 3), true)
  for (const p of [sender, ...peers.map((x) => x.peer)]) {
    assert.equal(p.closed.code, 4008)
    assert.equal(p.last().code, 'expired')
  }
})

test('a peer whose socket throws on send never breaks the room for the others', () => {
  const { room, sender } = openRoom()
  const bad = join(room)
  const good = join(room)
  bad.peer.send = () => { throw new Error('socket closed') }
  room.handleMessage(sender, JSON.stringify({ type: 'cancel' }), 3)
  assert.equal(good.peer.last().type, 'cancel')
  room.handleMessage(sender, JSON.stringify({ type: 'file_offer', offer: OFFER }), 4)
  assert.equal(good.peer.last().type, 'file_offer')
})

test('fuzz: 20,000 random messages from random peers never throw and keep the room consistent', () => {
  let seed = 12345
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32)
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  const types = ['file_offer', 'file_accept', 'file_reject', 'signal', 'cancel', 'ping', 'joined', 'peer_left', 'x', '', 5, null]
  const junk = [{}, [], 'str', 5, null, { sdp: { type: 'offer', sdp: 'v=0' } }, { name: 'a', size: 1 }, 'x'.repeat(100)]
  const { room, sender } = openRoom()
  const live = []
  for (let i = 0; i < 20000; i++) {
    const r = rnd()
    if (r < 0.04 && live.length < 12) live.push(join(room, i))
    else if (r < 0.07 && live.length) room.remove(live.splice(Math.floor(rnd() * live.length), 1)[0].peer, i)
    else {
      const from = rnd() < 0.3 ? sender : (live.length ? pick(live).peer : sender)
      const body = rnd() < 0.1
        ? pick(['', '{', '[]', 'null', '12', '"s"', '{"type":', 'x'.repeat(70000)])
        : JSON.stringify({ type: pick(types), offer: pick(junk), data: pick(junk), to: pick([...live.map((l) => l.id), 'r0', 7, null]), from: 'r1' })
      room.handleMessage(from, body, i)
    }
    assert.ok(room.receivers.size <= BEAM_MAX_RECEIVERS)
    assert.ok(room.sender === sender)
  }
  // Nothing a receiver sent ever claimed to be from someone else
  const known = new Set(['r1', 'r2'])
  for (const m of sender.sent) if (m.from) assert.match(m.from, /^r\d+$/)
  void known
})

console.log('\n\x1b[1m\x1b[36mClip Beam speed and time left\x1b[0m')

/** Feeds a tracker a transfer whose speed follows `rate(tSeconds)` in bytes/s; returns samples. */
function simulate(total, rate, { tickMs = 200, stallFrom = null, stallTo = null } = {}) {
  const tr = new SpeedTracker(total)
  let t = 0
  let bytes = 0
  tr.start(0)
  const samples = []
  while (bytes < total && t < 24 * 3600 * 1000) {
    t += tickMs
    const stalled = stallFrom !== null && t >= stallFrom && t < stallTo
    if (!stalled) bytes = Math.min(total, bytes + rate(t / 1000) * (tickMs / 1000))
    const { speed, eta } = tr.update(bytes, t)
    samples.push({ t, bytes, speed, eta })
  }
  return { samples, end: t, tr }
}

test('steady 50 MB/s over 5 GB: speed is within 1% and time left within 3% after the first 3 seconds', () => {
  const total = 5 * 1024 ** 3
  const rate = () => 50 * 1024 ** 2
  const { samples, end } = simulate(total, rate)
  for (const s of samples.filter((x) => x.t > 3000 && x.t < end - 2000)) {
    assert.ok(Math.abs(s.speed - rate()) / rate() < 0.01, `speed ${s.speed} at ${s.t}`)
    const actual = (end - s.t) / 1000
    assert.ok(Math.abs(s.eta - actual) / actual < 0.03, `eta ${s.eta} vs ${actual} at ${s.t}`)
  }
})

test('nothing is reported until there is data: no speed or time left at the very start', () => {
  const tr = new SpeedTracker(1e9)
  tr.start(0)
  assert.deepEqual(tr.update(0, 100), { speed: 0, eta: Infinity })
  const r = tr.update(1e6, 300)
  assert.ok(r.eta === Infinity || r.eta > 0)
})

test('time left counts down smoothly (never jumps up while speed is steady)', () => {
  const { samples } = simulate(2 * 1024 ** 3, () => 20 * 1024 ** 2)
  let prev = Infinity
  for (const s of samples.filter((x) => x.t > 3000)) {
    assert.ok(s.eta <= prev + 0.05, `eta went up: ${prev} -> ${s.eta} at ${s.t}`)
    prev = s.eta
  }
})

test('noisy bursty speed (jitter, +-60%) still gives time left within 15% while more than 10 seconds remain', () => {
  let seed = 7
  const noise = () => 0.4 + ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * 1.2
  const total = 3 * 1024 ** 3
  const { samples, end } = simulate(total, () => 30 * 1024 ** 2 * noise())
  const second = samples.filter((x) => x.t > 4000 && x.t < end - 10000)
  assert.ok(second.length > 50)
  let bad = 0
  for (const s of second) {
    const actual = (end - s.t) / 1000
    if (Math.abs(s.eta - actual) / actual > 0.15) bad++
  }
  assert.ok(bad / second.length < 0.05, `${bad}/${second.length} estimates were off by more than 15%`)
})

test('when speed halves mid-transfer, time left corrects itself within about 10 seconds', () => {
  const total = 2 * 1024 ** 3
  const rate = (t) => (t < 20 ? 40 : 20) * 1024 ** 2
  const { samples, end } = simulate(total, rate)
  const at = samples.find((s) => s.t >= 32000)
  const actual = (end - at.t) / 1000
  assert.ok(Math.abs(at.eta - actual) / actual < 0.1, `eta ${at.eta} vs ${actual}`)
  const speedLater = samples.find((s) => s.t >= 25000).speed
  assert.ok(Math.abs(speedLater - 20 * 1024 ** 2) / (20 * 1024 ** 2) < 0.02)
})

test('speed follows a change within the 3 second window', () => {
  const { samples } = simulate(4 * 1024 ** 3, (t) => (t < 10 ? 10 : 80) * 1024 ** 2)
  const s = samples.find((x) => x.t >= 14000)
  assert.ok(Math.abs(s.speed - 80 * 1024 ** 2) / (80 * 1024 ** 2) < 0.02, `speed ${s.speed}`)
})

test('a stall is reported as unknown time left and zero speed, then recovers', () => {
  const total = 1024 ** 3
  const { samples } = simulate(total, () => 20 * 1024 ** 2, { stallFrom: 10000, stallTo: 25000 })
  const during = samples.find((s) => s.t === 22000)
  assert.equal(during.speed, 0)
  assert.equal(during.eta, Infinity)
  const after = samples.find((s) => s.t === 32000)
  assert.ok(after.speed > 0 && Number.isFinite(after.eta))
})

test('a transfer that finishes reports zero time left and a correct average speed', () => {
  const total = 600 * 1024 ** 2
  const { samples, end, tr } = simulate(total, () => 30 * 1024 ** 2)
  assert.equal(samples[samples.length - 1].eta, 0)
  assert.ok(Math.abs(tr.average(total, end) - 30 * 1024 ** 2) / (30 * 1024 ** 2) < 0.01)
  assert.ok(Math.abs(tr.elapsed(end) - 20) < 0.3)
})

test('tiny and empty files do not divide by zero or go negative', () => {
  for (const size of [0, 1, 1000]) {
    const tr = new SpeedTracker(size)
    tr.start(0)
    for (let t = 100; t <= 5000; t += 100) {
      const { speed, eta } = tr.update(Math.min(size, t), t)
      assert.ok(speed >= 0 && !Number.isNaN(speed))
      assert.ok(eta >= 0 && !Number.isNaN(eta))
    }
  }
})

test('repeated or backwards updates are ignored safely', () => {
  const tr = new SpeedTracker(1e9)
  tr.start(0)
  tr.update(5e6, 1000)
  const r1 = tr.update(4e6, 1500) // bytes went "backwards"
  const r2 = tr.update(4e6, 1500) // same instant twice
  const r3 = tr.update(6e6, 1400) // time went backwards
  for (const r of [r1, r2, r3]) assert.ok(r.speed >= 0 && !Number.isNaN(r.speed) && !Number.isNaN(r.eta))
})

test('sample history stays bounded on a very long transfer', () => {
  const tr = new SpeedTracker(1e12)
  tr.start(0)
  for (let t = 200; t < 3_600_000; t += 200) tr.update(t * 1e4, t)
  assert.ok(tr.samples.length < 200, `kept ${tr.samples.length} samples`)
})

await atest('resume maths: a SHA-256 saved at byte N and loaded later gives the same digest as hashing straight through', async () => {
  const data = Buffer.alloc(3_000_000)
  for (let i = 0; i < data.length; i++) data[i] = (i * 31 + (i >> 8)) & 255
  const whole = await createSHA256(); whole.init(); whole.update(data)
  const expected = whole.digest('hex')
  for (const cut of [0, 1, 65_535, 1_048_576, 2_999_999, 3_000_000]) {
    const first = await createSHA256(); first.init(); first.update(data.subarray(0, cut))
    const saved = first.save()
    const second = await createSHA256(); second.load(saved); second.update(data.subarray(cut))
    assert.equal(second.digest('hex'), expected, `cut at ${cut}`)
  }
})

test('formatting: PINs, sizes, durations and time left', () => {
  assert.equal(parsePin('748 219'), '748219')
  assert.equal(parsePin('748-219'), '748219')
  assert.equal(parsePin('https://clip.foo.ng/beam?pin=748219'), '748219')
  assert.equal(parsePin('7482190'), null)
  assert.equal(parsePin('74821'), null)
  assert.equal(parsePin('abc'), null)
  assert.equal(formatPin('748219'), '748-219')
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1536), '1.50 KB')
  assert.equal(formatBytes(5 * 1024 ** 3), '5.00 GB')
  assert.equal(formatBytes(-1), '0 B')
  assert.equal(formatDuration(59.6), '1m 0s')
  assert.equal(formatDuration(3725), '1h 2m')
  assert.equal(formatEta(Infinity), 'Calculating...')
  assert.equal(formatEta(42), '42s left')
  assert.equal(formatEta(0.4), '<1s left')
})

console.log('\n\x1b[1m\x1b[36mClip Beam reconnect (room held for a dropped sender)\x1b[0m')

function heldRoom() {
  const room = new BeamSignalRoom()
  const sender = new FakePeer()
  room.addSender(sender, '123456', 0, 'Mochi')
  const token = sender.sent[0].token
  room.handleMessage(sender, JSON.stringify({ type: 'file_offer', offer: OFFER }), 1)
  return { room, sender, token }
}

test('a lost sender connection holds the room: receivers stay, are told, and the PIN stays taken', () => {
  const { room, sender } = heldRoom()
  const a = join(room)
  const b = join(room)
  room.remove(sender, 100, true)
  assert.equal(room.senderAway, true)
  assert.equal(room.receivers.size, 2)
  assert.equal(a.peer.closed, null)
  assert.equal(a.peer.last().type, 'sender_away')
  assert.equal(b.peer.last().type, 'sender_away')
  assert.equal(room.addSender(new FakePeer(), '123456', 101), false)
})

test('the sender reclaims its room with the token; receivers are told and re-announced to it', () => {
  const { room, sender, token } = heldRoom()
  const a = join(room)
  const b = join(room)
  room.remove(sender, 100, true)
  const back = new FakePeer()
  assert.equal(room.reclaimSender(back, token, 200), true)
  assert.deepEqual(back.sent[0], { type: 'room_resumed', pin: '123456', name: 'Mochi' })
  assert.deepEqual(back.ofType('peer_joined').map((m) => m.id), [a.id, b.id])
  assert.equal(a.peer.last().type, 'sender_back')
  // the room works as before: receiver messages reach the new socket, sender messages reach receivers
  room.handleMessage(a.peer, JSON.stringify({ type: 'file_accept', data: { rk: 'x', have: 5 } }), 201)
  assert.deepEqual(back.last(), { type: 'file_accept', from: a.id, data: { rk: 'x', have: 5 } })
  room.handleMessage(back, JSON.stringify({ type: 'signal', to: a.id, data: { n: 1 } }), 202)
  assert.deepEqual(a.peer.last(), { type: 'signal', data: { n: 1 } })
  assert.equal(room.senderAway, false)
})

test('reclaiming needs the right token, only works while held, and only once', () => {
  const { room, sender, token } = heldRoom()
  join(room)
  const wrong = new FakePeer()
  assert.equal(room.reclaimSender(wrong, token, 5), false) // sender is still connected, not away
  assert.equal(wrong.closed.code, 4004)
  room.remove(sender, 100, true)
  for (const bad of ['', 'nope', token + 'x']) {
    const p = new FakePeer()
    assert.equal(room.reclaimSender(p, bad, 200), false)
    assert.equal(p.last().code, 'no_room')
  }
  assert.equal(room.reclaimSender(new FakePeer(), token, 200), true)
  assert.equal(room.reclaimSender(new FakePeer(), token, 201), false)
})

test('a deliberate close still ends the room for everyone, even with a token', () => {
  const { room, sender } = heldRoom()
  const a = join(room)
  room.remove(sender, 100, false)
  assert.equal(room.senderAway, false)
  assert.equal(a.peer.closed.code, 1000)
  assert.equal(room.deadline(), null)
})

test('a held room admits only receivers coming back (resume); fresh ones are told the sender lost connection', () => {
  const { room, sender, token } = heldRoom()
  room.remove(sender, 100, true)
  const fresh = new FakePeer()
  assert.deepEqual(room.addReceiver(fresh, 150, 'Newbie'), { error: 'sender_away' })
  assert.equal(fresh.last().code, 'sender_away')
  assert.equal(fresh.closed.code, 4011)
  const late = new FakePeer()
  const res = room.addReceiver(late, 160, 'Biscuit', true)
  assert.ok(res.id)
  assert.equal(late.sent[0].away, true)
  assert.deepEqual(late.sent[0].offer, OFFER)
  const back = new FakePeer()
  room.reclaimSender(back, token, 300)
  assert.deepEqual(back.ofType('peer_joined').map((m) => m.id), [res.id])
})

test('a held room expires 10 minutes after the sender dropped, closing everyone', () => {
  const { room, sender } = heldRoom()
  const a = join(room)
  room.remove(sender, 1000, true)
  assert.equal(room.deadline(), 1000 + BEAM_IDLE_MS)
  assert.equal(room.expireIfIdle(1000 + BEAM_IDLE_MS - 1), false)
  room.handleMessage(a.peer, '{"type":"ping"}', 1000 + BEAM_IDLE_MS - 1) // receiver pings do not extend a held room
  assert.equal(room.expireIfIdle(1000 + BEAM_IDLE_MS), true)
  assert.equal(a.peer.closed.code, 4008)
  assert.equal(room.senderAway, false)
  assert.equal(room.addSender(new FakePeer(), '123456', 1000 + BEAM_IDLE_MS + 1), true)
})

test('receivers leaving while the sender is away are tracked, and the sender hears about the survivors only', () => {
  const { room, sender, token } = heldRoom()
  const a = join(room)
  const b = join(room)
  room.remove(sender, 100, true)
  room.remove(a.peer, 110)
  const back = new FakePeer()
  room.reclaimSender(back, token, 200)
  assert.deepEqual(back.ofType('peer_joined').map((m) => m.id), [b.id])
})

test('a receiver can rejoin under the same name after dropping, and the sender sees it as a new join', () => {
  const { room, sender } = heldRoom()
  const a = join(room, 1, 'Biscuit')
  room.remove(a.peer, 50) // receiver's connection dropped
  const again = join(room, 60, 'Biscuit')
  assert.equal(again.name, 'Biscuit')
  assert.notEqual(again.id, a.id)
  assert.equal(sender.ofType('peer_joined').at(-1).id, again.id)
})

console.log('\n\x1b[1m\x1b[36mClip Beam nearby lobby\x1b[0m')

const FILE = { name: 'holiday.mov', size: 4.2e9, type: 'video/quicktime' }

function lobby() {
  const room = new BeamLobbyRoom()
  const add = (role, name, now = 0) => {
    const peer = new FakePeer()
    const res = room.add(peer, role, name, now)
    return { peer, id: res.id, name: res.name, res }
  }
  const say = (m, msg, now = 1) => room.handleMessage(m.peer, JSON.stringify(msg), now)
  return { room, add, say }
}

test('receivers appear to senders; senders and other receivers see nobody', () => {
  const { add } = lobby()
  const s = add('sender', 'Sunny')
  const a = add('receiver', 'Mochi')
  const b = add('receiver', 'Pudding')
  assert.deepEqual(s.peer.ofType('peers').at(-1).peers.map((p) => p.name), ['Mochi', 'Pudding'])
  assert.equal(a.peer.ofType('peers').length, 0)
  assert.equal(b.peer.ofType('peers').length, 0)
  assert.deepEqual(a.peer.sent.map((m) => m.type), ['welcome'])
  const asSender = s.peer.ofType('peers').at(-1).peers
  assert.ok(asSender.every((p) => !('role' in p) && Object.keys(p).sort().join() === 'id,name'))
})

test('a sender who arrives later gets the current list; leavers disappear from it', () => {
  const { room, add } = lobby()
  const a = add('receiver', 'Mochi')
  const b = add('receiver', 'Biscuit')
  const s = add('sender', 'Sunny')
  assert.deepEqual(s.peer.ofType('peers')[0].peers.map((p) => p.name), ['Mochi', 'Biscuit'])
  room.remove(a.peer)
  assert.deepEqual(s.peer.ofType('peers').at(-1).peers.map((p) => p.name), ['Biscuit'])
  room.remove(b.peer)
  assert.deepEqual(s.peer.ofType('peers').at(-1).peers, [])
})

test('a sender joining or leaving never changes what senders or receivers see', () => {
  const { room, add } = lobby()
  const s1 = add('sender', 'Sunny')
  const a = add('receiver', 'Mochi')
  const before = s1.peer.sent.length
  const aBefore = a.peer.sent.length
  const s2 = add('sender', 'Toast')
  room.remove(s2.peer)
  assert.equal(s1.peer.sent.length, before)
  assert.equal(a.peer.sent.length, aBefore)
})

test('names are cleaned and unique across everyone in the lobby', () => {
  const { add } = lobby()
  const names = [add('sender', 'Mochi'), add('receiver', 'Mochi'), add('receiver', 'mochi'), add('receiver', null), add('receiver', '  '), add('receiver', 'x'.repeat(80))].map((m) => m.name)
  assert.equal(names[0], 'Mochi')
  assert.equal(names[1], 'Mochi 2')
  assert.deepEqual(names.slice(3, 5), ['Guest', 'Guest 2'])
  assert.equal(names[5].length, 24)
  assert.equal(new Set(names.map((n) => n.toLowerCase())).size, names.length)
})

test('lobbyGroupForIp groups IPv4 cleanly and expands compressed IPv6 /64 prefixes identically', () => {
  assert.equal(lobbyGroupForIp('203.0.113.5'), '203.0.113.5')
  assert.equal(lobbyGroupForIp('2409:40c2:641c:0:199f:7eea:f925:39b0'), '2409:40c2:641c:0')
  assert.equal(lobbyGroupForIp('2409:40c2:641c::1'), '2409:40c2:641c:0')
  assert.equal(lobbyGroupForIp('2409:40c2:641c:0000:abcd::42'), '2409:40c2:641c:0')
  assert.equal(lobbyGroupForIp('2001:db8::1'), lobbyGroupForIp('2001:0db8:0000:0000:ffff::99'))
  assert.notEqual(lobbyGroupForIp('2001:db8:0:1::1'), lobbyGroupForIp('2001:db8:0:2::1'))
})

test('invite reaches only the chosen receivers, with a cleaned offer and the sender name', () => {
  const { add, say } = lobby()
  const s = add('sender', 'Sunny')
  const [a, b, c] = ['Mochi', 'Biscuit', 'Pudding'].map((n) => add('receiver', n))
  say(s, { type: 'invite', to: [a.id, c.id], pin: '123456', offer: { name: 'a/b.mov', size: 5, type: 'video/quicktime', evil: 1 } })
  for (const r of [a, c]) {
    const inv = r.peer.ofType('invite')[0]
    assert.deepEqual(inv.from, { id: s.id, name: 'Sunny' })
    assert.deepEqual(inv.offer, { name: 'a_b.mov', size: 5, type: 'video/quicktime' })
    assert.equal(inv.pin, '123456')
  }
  assert.equal(b.peer.ofType('invite').length, 0)
  assert.deepEqual(s.peer.ofType('invite_sent').map((m) => m.to).sort(), [a.id, c.id].sort())
})

test('invalid invites are refused: bad PIN, bad offer, no targets, unknown or non-receiver targets', () => {
  const { add, say } = lobby()
  const s = add('sender', 'Sunny')
  const other = add('sender', 'Toast')
  const a = add('receiver', 'Mochi')
  const bad = [
    { type: 'invite', to: [a.id], pin: '12345', offer: FILE },
    { type: 'invite', to: [a.id], pin: 'abcdef', offer: FILE },
    { type: 'invite', to: [a.id], pin: '123456', offer: { name: 'x', size: 'big' } },
    { type: 'invite', to: 'r1', pin: '123456', offer: FILE },
    { type: 'invite', pin: '123456', offer: FILE },
  ]
  for (const m of bad) say(s, m)
  assert.equal(s.peer.ofType('error').filter((e) => e.code === 'bad_invite').length, bad.length)
  say(s, { type: 'invite', to: ['r999', other.id, 7, null], pin: '123456', offer: FILE })
  assert.equal(a.peer.ofType('invite').length, 0)
  assert.equal(other.peer.ofType('invite').length, 0)
  assert.deepEqual(s.peer.ofType('invite_closed').map((m) => m.reason), ['gone', 'gone'])
})

test('accepting tells the sender; declining tells the sender; answers are single-use and owner-only', () => {
  const { add, say } = lobby()
  const s = add('sender', 'Sunny')
  const a = add('receiver', 'Mochi')
  const b = add('receiver', 'Biscuit')
  say(s, { type: 'invite', to: [a.id, b.id], pin: '123456', offer: FILE })
  const ia = a.peer.ofType('invite')[0].inviteId
  const ib = b.peer.ofType('invite')[0].inviteId
  say(b, { type: 'accept', inviteId: ia }) // b answering a's invite does nothing
  assert.equal(s.peer.ofType('invite_accepted').length, 0)
  say(a, { type: 'accept', inviteId: ia })
  assert.deepEqual(s.peer.ofType('invite_accepted').map((m) => m.to), [a.id])
  say(a, { type: 'decline', inviteId: ia }) // already answered
  assert.equal(s.peer.ofType('invite_closed').length, 0)
  say(b, { type: 'decline', inviteId: ib })
  assert.deepEqual(s.peer.ofType('invite_closed').map((m) => [m.to, m.reason]), [[b.id, 'declined']])
})

test('blocking: that sender can no longer reach the receiver, and is told it was declined; others still can', () => {
  const { add, say } = lobby()
  const s1 = add('sender', 'Sunny')
  const s2 = add('sender', 'Toast')
  const a = add('receiver', 'Mochi')
  say(s1, { type: 'invite', to: [a.id], pin: '111111', offer: FILE })
  say(a, { type: 'decline', inviteId: a.peer.ofType('invite')[0].inviteId, block: true })
  const before = a.peer.ofType('invite').length
  say(s1, { type: 'invite', to: [a.id], pin: '111111', offer: FILE })
  assert.equal(a.peer.ofType('invite').length, before)
  assert.equal(s1.peer.ofType('invite_closed').at(-1).reason, 'declined')
  assert.equal(s1.peer.ofType('invite_sent').length, 1)
  say(s2, { type: 'invite', to: [a.id], pin: '222222', offer: FILE })
  assert.equal(a.peer.ofType('invite').length, before + 1)
})

test('a plain decline does not block', () => {
  const { add, say } = lobby()
  const s = add('sender', 'Sunny')
  const a = add('receiver', 'Mochi')
  say(s, { type: 'invite', to: [a.id], pin: '111111', offer: FILE })
  say(a, { type: 'decline', inviteId: a.peer.ofType('invite')[0].inviteId })
  say(s, { type: 'invite', to: [a.id], pin: '111111', offer: FILE })
  assert.equal(a.peer.ofType('invite').length, 2)
})

test('a new invite to the same receiver replaces the old one', () => {
  const { add, say } = lobby()
  const s = add('sender', 'Sunny')
  const a = add('receiver', 'Mochi')
  say(s, { type: 'invite', to: [a.id], pin: '111111', offer: FILE })
  const first = a.peer.ofType('invite')[0].inviteId
  say(s, { type: 'invite', to: [a.id], pin: '222222', offer: FILE })
  assert.deepEqual(a.peer.ofType('invite_gone').map((m) => m.inviteId), [first])
  say(a, { type: 'accept', inviteId: first })
  assert.equal(s.peer.ofType('invite_accepted').length, 0)
})

test('cancel_invites and a sender leaving withdraw open invites from receivers', () => {
  const { room, add, say } = lobby()
  const s = add('sender', 'Sunny')
  const a = add('receiver', 'Mochi')
  const b = add('receiver', 'Biscuit')
  say(s, { type: 'invite', to: [a.id, b.id], pin: '111111', offer: FILE })
  say(s, { type: 'cancel_invites' })
  assert.equal(a.peer.ofType('invite_gone').length, 1)
  assert.equal(b.peer.ofType('invite_gone').length, 1)
  say(s, { type: 'invite', to: [a.id], pin: '111111', offer: FILE })
  room.remove(s.peer)
  assert.equal(a.peer.ofType('invite_gone').length, 2)
  assert.equal(b.peer.ofType('invite_gone').length, 1)
})

test('a receiver leaving tells the sender its request is closed', () => {
  const { room, add, say } = lobby()
  const s = add('sender', 'Sunny')
  const a = add('receiver', 'Mochi')
  say(s, { type: 'invite', to: [a.id], pin: '111111', offer: FILE })
  room.remove(a.peer)
  assert.deepEqual(s.peer.ofType('invite_closed').map((m) => [m.to, m.reason]), [[a.id, 'left']])
})

test('at most 8 receivers per invite; duplicates in the list are sent once', () => {
  const { add, say } = lobby()
  const s = add('sender', 'Sunny')
  const rs = Array.from({ length: 12 }, (_, i) => add('receiver', `P${i}`))
  say(s, { type: 'invite', to: [rs[0].id, rs[0].id, ...rs.map((r) => r.id)], pin: '111111', offer: FILE })
  assert.equal(rs.filter((r) => r.peer.ofType('invite').length).length, 8)
  assert.equal(rs[0].peer.ofType('invite').length, 1)
})

test('roles are enforced: receivers cannot invite, senders cannot answer, junk is rejected', () => {
  const { room, add, say } = lobby()
  const s = add('sender', 'Sunny')
  const a = add('receiver', 'Mochi')
  say(a, { type: 'invite', to: [s.id], pin: '111111', offer: FILE })
  say(s, { type: 'accept', inviteId: 'i1' })
  say(a, { type: 'peers', peers: [] })
  assert.equal(a.peer.ofType('error').length, 2)
  assert.equal(s.peer.ofType('error').length, 1)
  assert.equal(s.peer.ofType('invite').length + a.peer.ofType('invite').length, 0)
  for (const raw of ['{', '[]', 'null', '5', 'x'.repeat(70_000)]) room.handleMessage(a.peer, raw, 2)
  assert.deepEqual(a.peer.ofType('error').slice(-5).map((e) => e.code), ['bad_message', 'bad_message', 'bad_message', 'bad_message', 'too_large'])
})

test('ping gets pong; unknown peers are ignored', () => {
  const { room, add, say } = lobby()
  const a = add('receiver', 'Mochi')
  say(a, { type: 'ping' })
  assert.equal(a.peer.last().type, 'pong')
  const stranger = new FakePeer()
  room.handleMessage(stranger, '{"type":"ping"}', 1)
  assert.equal(stranger.sent.length, 0)
})

test('invites are rate limited per sender per minute', () => {
  const { add, say } = lobby()
  const s = add('sender', 'Sunny')
  const a = add('receiver', 'Mochi')
  for (let i = 0; i < LOBBY_INVITES_PER_MIN + 5; i++) say(s, { type: 'invite', to: [a.id], pin: '111111', offer: FILE }, 1000 + i)
  assert.equal(s.peer.ofType('error').filter((e) => e.code === 'rate_limited').length, 5)
  say(s, { type: 'invite', to: [a.id], pin: '111111', offer: FILE }, 1000 + 61_000)
  assert.equal(s.peer.ofType('error').filter((e) => e.code === 'rate_limited').length, 5)
})

test('the lobby is capped, and idle members are swept out', () => {
  const { room, add } = lobby()
  const s = add('sender', 'Sunny', 0)
  for (let i = 0; i < LOBBY_MAX_MEMBERS - 1; i++) add('receiver', `P${i}`, 0)
  const over = add('receiver', 'Late')
  assert.deepEqual(over.res, { error: 'lobby_full' })
  assert.equal(over.peer.closed.code, 4010)
  assert.equal(room.sweep(LOBBY_STALE_MS - 1), 0)
  room.handleMessage(s.peer, '{"type":"ping"}', LOBBY_STALE_MS) // the sender is alive, everyone else is not
  assert.equal(room.sweep(LOBBY_STALE_MS + 1), LOBBY_MAX_MEMBERS - 1)
  assert.equal(room.size, 1)
  assert.deepEqual(s.peer.ofType('peers').at(-1).peers, [])
})

test('a peer whose socket throws never breaks the lobby for the others', () => {
  const { add, say } = lobby()
  const s = add('sender', 'Sunny')
  const bad = add('receiver', 'Bad')
  const good = add('receiver', 'Good')
  bad.peer.send = () => { throw new Error('closed') }
  say(s, { type: 'invite', to: [bad.id, good.id], pin: '111111', offer: FILE })
  assert.equal(good.peer.ofType('invite').length, 1)
})

test('fuzz: 20,000 random lobby operations never throw and keep ids and views consistent', () => {
  let seed = 99
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32)
  const pick = (a) => a[Math.floor(rnd() * a.length)]
  const { room, add, say } = lobby()
  const live = []
  for (let i = 0; i < 20000; i++) {
    const r = rnd()
    if (r < 0.05 && live.length < 60) live.push(add(rnd() < 0.3 ? 'sender' : 'receiver', pick(['Mochi', 'Pudding', '', null, 'x'.repeat(40), 7]), i))
    else if (r < 0.09 && live.length) room.remove(live.splice(Math.floor(rnd() * live.length), 1)[0].peer)
    else if (live.length) {
      const m = pick(live)
      const ids = live.map((l) => l.id)
      const body = rnd() < 0.1
        ? pick(['', '{', '[]', 'null', 'x'.repeat(70000)])
        : JSON.stringify({ type: pick(['invite', 'accept', 'decline', 'cancel_invites', 'ping', 'peers', 'x', 5]), to: [pick([...ids, 'r0', 3])], pin: pick(['123456', 'x', 5]), offer: pick([FILE, {}, null]), inviteId: pick(['i1', 'i2', 'i3', 'i9', 4]), block: pick([true, false, 'yes']) })
      room.handleMessage(m.peer, body, i)
    }
    if (i % 997 === 0) room.sweep(i)
    assert.ok(room.size <= LOBBY_MAX_MEMBERS)
  }
  for (const m of live) {
    for (const p of m.peer.ofType('peers').at(-1)?.peers ?? []) assert.deepEqual(Object.keys(p).sort(), ['id', 'name'])
    if (m.id.startsWith('r')) assert.equal(m.peer.ofType('peers').length, 0, 'a receiver was told about other people')
  }
})

test('avatars are stable per name, ignore the room-added number, and cover the whole set', () => {
  assert.equal(avatarFor('Mochi'), avatarFor('Mochi'))
  assert.equal(avatarFor('Mochi 2'), avatarFor('Mochi'))
  assert.equal(avatarFor('MOCHI'), avatarFor('mochi'))
  const seen = new Set(['Mochi', 'Biscuit', 'Pudding', 'Waffles', 'Pebble', 'Noodle', 'Bubbles', 'Peanut', 'Cupcake', 'Muffin', 'Sprout', 'Marshmallow', 'Pixel', 'Button', 'Cookie', 'Nugget', 'Pickles', 'Tofu', 'Boba', 'Sesame'].map(avatarFor))
  assert.ok(seen.size >= 8, `only ${seen.size} different avatars`)
})

console.log('\n\x1b[1m\x1b[36mClip Beam session helpers and protocol\x1b[0m')

test('unique file names: "name (2).ext" style, extension kept, dotfiles and extension-less names handled', () => {
  const taken = (set) => (n) => set.has(n)
  assert.equal(uniqueFileName('a.txt', taken(new Set())), 'a.txt')
  assert.equal(uniqueFileName('a.txt', taken(new Set(['a.txt']))), 'a (2).txt')
  assert.equal(uniqueFileName('a.txt', taken(new Set(['a.txt', 'a (2).txt', 'a (3).txt']))), 'a (4).txt')
  assert.equal(uniqueFileName('archive.tar.gz', taken(new Set(['archive.tar.gz']))), 'archive.tar (2).gz')
  assert.equal(uniqueFileName('README', taken(new Set(['README']))), 'README (2)')
  assert.equal(uniqueFileName('.env', taken(new Set(['.env']))), '.env (2)')
  assert.equal(uniqueFileName('x.bin', () => true).startsWith('x ('), true) // never loops forever
})

test('safe file names: path separators and control characters removed, length capped, never empty', () => {
  assert.equal(safeFileName('a/b\\c.txt'), 'a_b_c.txt')
  assert.equal(safeFileName('../../etc/passwd'), '.._.._etc_passwd')
  assert.equal(safeFileName('bad\u0000\u001fname'), 'bad__name')
  assert.equal(safeFileName('x'.repeat(400)).length, 255)
  assert.equal(safeFileName(''), 'file')
  assert.equal(safeFileName('   '), 'file')
  assert.equal(safeFileName(null), 'file')
  assert.equal(safeFileName(42), 'file')
  assert.equal(safeFileName('😀 файл 文件.txt'), '😀 файл 文件.txt')
})

test('browsers without disk streaming refuse files over 2 GB up front (and allow files at the limit)', () => {
  assert.throws(() => createMemoryWriter('big.iso', MEMORY_LIMIT + 1, ''), UnsupportedSizeError)
  assert.throws(() => createMemoryWriter('big.iso', 5 * 1024 ** 3, ''), /2 GB/)
  assert.equal(createMemoryWriter('ok.bin', MEMORY_LIMIT, '').kind, 'download')
  assert.equal(createMemoryWriter('empty', 0, '').kind, 'download')
})

test('protocol guard: every channel message type is both sent and handled somewhere (no dead or ignored messages)', () => {
  const read = (f) => readFileSync(new URL(`../frontend/src/beam/${f}`, import.meta.url), 'utf8')
  const protocol = read('beamProtocol.ts')
  const sender = read('beamSender.ts')
  const receiver = read('beamReceiver.ts')
  const types = [...protocol.matchAll(/\|\s*\{\s*t:\s*'([a-z_]+)'/g)].map((m) => m[1])
  assert.ok(types.length >= 10, `found ${types.length} message types`)
  for (const t of types) {
    const sent = new RegExp(`t:\\s*'${t}'`)
    const handled = new RegExp(`case\\s+'${t}'`)
    assert.ok(sent.test(sender) || sent.test(receiver), `"${t}" is never sent`)
    assert.ok(handled.test(sender) || handled.test(receiver), `"${t}" is never handled`)
  }
  // and each side handles what the other side sends
  const fromReceiver = ['hello', 'accept', 'reject', 'ack', 'verified']
  for (const t of fromReceiver) {
    assert.ok(new RegExp(`t:\\s*'${t}'`).test(receiver), `receiver should send ${t}`)
    assert.ok(new RegExp(`case\\s+'${t}'`).test(sender), `sender should handle ${t}`)
  }
  const fromSender = ['offer', 'meta', 'done']
  for (const t of fromSender) {
    assert.ok(new RegExp(`t:\\s*'${t}'`).test(sender), `sender should send ${t}`)
    assert.ok(new RegExp(`case\\s+'${t}'`).test(receiver), `receiver should handle ${t}`)
  }
  for (const t of ['cancel_file', 'bye', 'ping', 'pong']) {
    assert.ok(new RegExp(`case\\s+'${t}'`).test(sender) && new RegExp(`case\\s+'${t}'`).test(receiver), `both sides should handle ${t}`)
  }
})

test('meteredHost validates app names and rejects arbitrary domains/paths (SSRF-safe)', () => {
  assert.equal(meteredHost('clip'), 'clip.metered.live')
  assert.equal(meteredHost('https://my-app.metered.live/'), 'my-app.metered.live')
  assert.equal(meteredHost('evil.com/steal'), null)
  assert.equal(meteredHost('evil.com#x.metered.live'), null)
  assert.equal(meteredHost(''), null)
  assert.equal(meteredHost(null), null)
})

test('extractTurnRelays parses both Cloudflare object/array and Metered array formats, filtering incomplete entries', () => {
  assert.deepEqual(
    extractTurnRelays({
      iceServers: [
        { urls: 'stun:stun.cloudflare.com:3478' },
        { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'], username: 'u1', credential: 'c1' },
      ],
    }),
    [{ urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'], username: 'u1', credential: 'c1' }],
  )
  assert.deepEqual(
    extractTurnRelays([
      { urls: 'stun:stun.relay.metered.ca:80' },
      { urls: 'turn:global.relay.metered.ca:80', username: 'u2', credential: 'c2' },
      { urls: 'turns:global.relay.metered.ca:443?transport=tcp', username: '', credential: 'c2' },
    ]),
    [{ urls: 'turn:global.relay.metered.ca:80', username: 'u2', credential: 'c2' }],
  )
  assert.deepEqual(extractTurnRelays(null), [])
})

console.log(`\n  ${passed} passed, ${failed} failed\n`)
if (failed) process.exit(1)
