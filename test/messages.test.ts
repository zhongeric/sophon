import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Ledger } from '../src/core/ledger.ts'
import type { Envelope, Json } from '../src/core/message-types.ts'
import { deliverPending, messageLog, parseEnvelope } from '../src/core/messages.ts'
import { memoryLedger } from './support/ledger.ts'

/** A memory ledger that counts its puts. */
function countingLedger(): Ledger & { puts: number } {
  const inner = memoryLedger()
  const ledger = {
    puts: 0,
    get: <T>(key: string) => inner.get<T>(key),
    put(key: string, value: unknown) {
      ledger.puts++
      inner.put(key, value)
    },
  }
  return ledger
}

/** A random number from 0 to 1 that only the seed decides (mulberry32). */
function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

test('send gives each receiver its own sequence from 1, and an envelope that is JSON', () => {
  const log = messageLog(memoryLedger(), 'a')
  assert.equal(log.self, 'a')
  const sent = [log.send('b', { n: 1 }), log.send('b', 'two'), log.send('c', [3]), log.send('b', null)]
  assert.deepEqual(sent, [
    { from: 'a', to: 'b', seq: 1, body: { n: 1 } },
    { from: 'a', to: 'b', seq: 2, body: 'two' },
    { from: 'a', to: 'c', seq: 1, body: [3] },
    { from: 'a', to: 'b', seq: 3, body: null },
  ])
  for (const envelope of sent) assert.deepEqual(JSON.parse(JSON.stringify(envelope)), envelope)
  assert.deepEqual(log.pending(), sent)
})

test('the pending messages are those that their receivers did not accept, also after the log opens again', () => {
  const ledger = memoryLedger()
  const log = messageLog(ledger, 'a')
  const [first, second, third] = [log.send('b', 1), log.send('c', 2), log.send('b', 3)]
  log.delivered(second!)
  assert.deepEqual(log.pending(), [first, third])
  log.delivered(second!)
  log.delivered({ from: 'a', to: 'b', seq: 9, body: 9 })
  assert.deepEqual(log.pending(), [first, third])

  const again = messageLog(ledger, 'a')
  assert.deepEqual(again.pending(), [first, third])
  assert.deepEqual(again.send('b', 4), { from: 'a', to: 'b', seq: 3, body: 4 })
  assert.deepEqual(again.send('c', 5), { from: 'a', to: 'c', seq: 2, body: 5 })
  again.delivered(first!)
  again.delivered(third!)
  assert.deepEqual(again.pending().map((envelope) => [envelope.to, envelope.seq]), [['b', 3], ['c', 2]])
})

test('accept records each pair of sender and sequence one time, also when messages come two times or out of order', () => {
  const ledger = memoryLedger()
  const log = messageLog(ledger, 'b')
  const from = (sender: string, seq: number): Envelope => ({ from: sender, to: 'b', seq, body: seq })
  assert.deepEqual(
    [from('a', 3), from('a', 1), from('a', 3), from('c', 1), from('a', 2), from('a', 1), from('c', 1)].map((envelope) => log.accept(envelope)),
    [true, true, false, true, true, false, false],
  )
  const again = messageLog(ledger, 'b')
  assert.equal(again.accept(from('a', 2)), false)
  assert.equal(again.accept(from('c', 2)), true)
  assert.throws(() => again.accept({ from: 'a', to: 'x', seq: 4, body: null }), /x/)
})

test('a message that comes again writes nothing to the ledger', () => {
  const ledger = countingLedger()
  const log = messageLog(ledger, 'b')
  assert.equal(log.accept({ from: 'a', to: 'b', seq: 1, body: 'x' }), true)
  const puts = ledger.puts
  assert.equal(log.accept({ from: 'a', to: 'b', seq: 1, body: 'x' }), false)
  assert.equal(ledger.puts, puts)
})

test('deliverPending tries each pending message one time, and keeps a message that its receiver did not accept', async () => {
  const log = messageLog(memoryLedger(), 'a')
  log.send('b', 1)
  log.send('c', 2)
  log.send('d', 3)
  const tried: string[] = []
  const left = await deliverPending(log, async (envelope) => {
    tried.push(envelope.to)
    if (envelope.to === 'c') throw new Error('no answer')
    return envelope.to !== 'd'
  })
  assert.deepEqual(tried, ['b', 'c', 'd'])
  assert.equal(left, 2)
  assert.deepEqual(log.pending().map((envelope) => envelope.to), ['c', 'd'])
  assert.equal(await deliverPending(log, async () => true), 0)
  assert.deepEqual(log.pending(), [])
})

test('deliverPending keeps a message that the log sends while a delivery waits for its answer', async () => {
  const log = messageLog(memoryLedger(), 'a')
  log.send('b', 'first')
  const left = await deliverPending(log, async (envelope) => {
    if (envelope.body === 'first') log.send('b', 'late')
    await new Promise((resolve) => setTimeout(resolve, 1))
    return envelope.body === 'first'
  })
  assert.equal(left, 1)
  assert.deepEqual(log.pending(), [{ from: 'a', to: 'b', seq: 2, body: 'late' }])
})

test('each message has one effect when the transport loses requests and answers, sends two times and changes the order', async () => {
  const next = random(7)
  const receiver = messageLog(memoryLedger(), 'r')
  const effects = new Map<string, number>()
  const arrivals: string[] = []
  const arrive = (envelope: Envelope) => {
    const copy = parseEnvelope(JSON.parse(JSON.stringify(envelope)))
    if (!receiver.accept(copy)) return
    const key = `${copy.from}#${copy.seq}`
    arrivals.push(key)
    effects.set(key, (effects.get(key) ?? 0) + 1)
  }
  const transport = async (envelope: Envelope) => {
    const roll = next()
    if (roll < 0.3) return false
    if (roll < 0.45) throw new Error('lost request')
    arrive(envelope)
    if (roll < 0.6) arrive(envelope)
    if (roll < 0.75) throw new Error('lost answer')
    return true
  }
  const senders = [messageLog(memoryLedger(), 'a'), messageLog(memoryLedger(), 'c')]
  const sent: string[] = []
  for (let index = 0; index < 40; index++) {
    const sender = senders[index % 2]!
    const envelope = sender.send('r', { index } satisfies Json)
    sent.push(`${envelope.from}#${envelope.seq}`)
  }
  let rounds = 0
  for (let left = 1; left > 0; rounds++) {
    assert.ok(rounds < 200, 'the messages did not arrive in 200 rounds')
    left = (await deliverPending(senders[0]!, transport)) + (await deliverPending(senders[1]!, transport))
  }
  assert.deepEqual([...effects.keys()].sort(), [...sent].sort())
  assert.ok([...effects.values()].every((count) => count === 1))
  const own = (sender: string) => arrivals.filter((key) => key.startsWith(`${sender}#`))
  assert.notDeepEqual(own('a'), sent.filter((key) => key.startsWith('a#')), 'the messages of a arrived in order, so the test did not change the order')
})

test('the ledger writes for each message stay the same with 10 and with 1,000 messages', async () => {
  const writes = async (count: number) => {
    const senderLedger = countingLedger()
    const receiverLedger = countingLedger()
    const sender = messageLog(senderLedger, 'a')
    const receiver = messageLog(receiverLedger, 'b')
    for (let index = 0; index < count; index++) sender.send('b', index)
    const transport = async (envelope: Envelope) => {
      receiver.accept(envelope)
      return true
    }
    assert.equal(await deliverPending(sender, transport), 0)
    return (senderLedger.puts + receiverLedger.puts) / count
  }
  const small = await writes(10)
  const large = await writes(1_000)
  assert.ok(large <= small * 1.2 && large >= small / 1.2, `${large} writes for each message at 1,000 messages, ${small} at 10`)
})

test('parseEnvelope gives a valid envelope and refuses other values', () => {
  const valid = { from: 'a', to: 'b', seq: 2, body: { text: 'x', list: [1, null] } }
  assert.deepEqual(parseEnvelope(JSON.parse(JSON.stringify(valid))), valid)
  assert.deepEqual(parseEnvelope({ from: 'a', to: 'b', seq: 1, body: null }), { from: 'a', to: 'b', seq: 1, body: null })
  const wrong: unknown[] = [
    null,
    'text',
    [],
    { to: 'b', seq: 1, body: 1 },
    { from: '', to: 'b', seq: 1, body: 1 },
    { from: 'a', to: 3, seq: 1, body: 1 },
    { from: 'a', to: 'b', seq: 0, body: 1 },
    { from: 'a', to: 'b', seq: 1.5, body: 1 },
    { from: 'a', to: 'b', seq: '1', body: 1 },
    { from: 'a', to: 'b', seq: 1 },
  ]
  for (const value of wrong) assert.throws(() => parseEnvelope(value), Error, JSON.stringify(value))
})
