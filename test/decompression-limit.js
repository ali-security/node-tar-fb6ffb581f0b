'use strict'

// The decompressor must stop at the limit of the ratio before it makes
// a large buffer, and the parser must not decompress or parse more than
// the reader takes. GHSA-9239-v992-p74f, GHSA-9hmx-4f52-v64x
const t = require('tap')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const minizlib = require('minizlib')
const Header = require('../lib/header.js')
const Parser = require('../lib/parse.js')
const ReadEntry = require('../lib/read-entry.js')
const Unpack = require('../lib/unpack.js')
const list = require('../lib/list.js')

// The maxOutputLength option of zlib is not on Node.js 10. There, the
// ratio is checked only after the output of each slice of input.
const hasOutputLimit = (() => {
  const g = new zlib.Gunzip()
  const has = typeof g._maxOutputLength === 'number'
  g.close()
  return has
})()
const noOutputLimit = !hasOutputLimit &&
  'zlib has no maxOutputLength option on this Node.js version'

// A parser that stalls must fail the test, and not hang the run.
const STALL_TIMEOUT = 20000
const settle = promise => {
  let timer
  const stalled = new Promise((res, rej) => {
    timer = setTimeout(() => rej(new Error('the parser stalled')),
      STALL_TIMEOUT)
  })
  const done = () => clearTimeout(timer)
  return Promise.race([promise, stalled]).then(v => {
    done()
    return v
  }, er => {
    done()
    throw er
  })
}

const EOA = Buffer.alloc(1024)
const hdr = h => {
  const block = Buffer.alloc(512)
  new Header(Object.assign({ mode: 0o644, type: 'File' }, h)).encode(block)
  return block
}
const pad = n => Buffer.alloc((512 - (n % 512)) % 512)

// Bytes that do not compress.
const noise = n => {
  const b = Buffer.alloc(n)
  let x = 7
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0
    b[i] = x >>> 24
  }
  return b
}

// Bytes that compress to about half: 16 different values.
const text = n => {
  const b = Buffer.alloc(n)
  let x = 11
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0
    b[i] = 0x61 + ((x >>> 16) & 15)
  }
  return b
}

const brotliCompress = data => zlib.brotliCompressSync(data, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
})

// A minizlib class that counts the bytes that zlib makes. When zlib
// stops at the limit, the output of that write is not counted: it is
// not given to the parser.
const counting = (Base, count) => class extends Base {
  constructor (opts) {
    super(opts)
    for (const s of Object.getOwnPropertySymbols(this)) {
      const h = this[s]
      if (h && typeof h._processChunk === 'function') {
        const processChunk = h._processChunk
        h._processChunk = function () {
          const out = processChunk.apply(this, arguments)
          // minizlib makes Buffer.concat give back the list of buffers
          const parts = Array.isArray(out) ? out : [out]
          for (const part of parts) {
            count.produced += part.length
          }
          return out
        }
      }
    }
  }
}

const mockParser = (t, name, count) => t.mock('../lib/parse.js', {
  minizlib: Object.assign({}, minizlib, {
    [name]: counting(minizlib[name], count),
  }),
})

const exceeded = {
  tarCode: 'TAR_ABORT',
  recoverable: false,
  message: /^max decompression ratio exceeded: /,
}

t.test('the ratio limit stops the decompression early', {
  skip: noOutputLimit,
}, t => {
  const size = 32 * 1024 * 1024
  const bomb = Buffer.concat([hdr({ path: 'bomb', size }), Buffer.alloc(size), EOA])
  const max = 10
  // Data that does not compress, before the bomb. Each slice of it
  // adds to the output that the ratio allows. A bomb in one large write
  // must not get the ratio of all of the write at once.
  const n = 256 * 1024
  const mixed = Buffer.concat([
    hdr({ path: 'noise', size: n }),
    noise(n),
    hdr({ path: 'bomb', size }),
    Buffer.alloc(size),
    EOA,
  ])
  const cases = [
    ['gzip', 'Unzip', bomb, zlib.gzipSync, {}, size],
    ['brotli', 'BrotliDecompress', bomb, brotliCompress, { brotli: true },
      size],
    ['gzip after data that does not compress', 'Unzip', mixed,
      zlib.gzipSync, {}, n + size],
  ]
  for (const [name, cls, plain, compress, opt, bodies] of cases) {
    t.test(name, t => {
      const data = compress(plain)
      const count = { produced: 0 }
      const P = mockParser(t, cls, count)
      const allowed = data.length * max
      t.ok(allowed < size / 10, 'the bomb is over the ratio')

      const p = new P(Object.assign({ maxDecompressionRatio: max }, opt))
      const errors = []
      p.on('error', er => errors.push(er))
      p.on('entry', entry => entry.resume())
      p.end(data)
      t.match(errors, [exceeded])
      t.equal(errors.length, 1)
      t.ok(count.produced <= allowed,
        `zlib made ${count.produced} bytes, at most ${allowed}`)

      // With no limit, all of it is decompressed.
      count.produced = 0
      let seen = 0
      const q = new P(Object.assign({ maxDecompressionRatio: Infinity }, opt))
      q.on('error', er => t.fail(er.message))
      q.on('entry', entry => {
        entry.on('data', c => {
          seen += c.length
        })
      })
      q.on('end', () => {
        t.equal(count.produced, plain.length)
        t.equal(seen, bodies)
        t.end()
      })
      q.end(data)
    })
  }
  t.end()
})

t.test('the ratio limit for a file that is read', t => {
  const size = 16 * 1024 * 1024
  const bomb = Buffer.concat([hdr({ path: 'bomb', size }), Buffer.alloc(size), EOA])
  const cwd = t.testdir({
    'bomb.tbr': brotliCompress(bomb),
    'bomb.tgz': zlib.gzipSync(bomb),
  })
  for (const name of ['bomb.tbr', 'bomb.tgz']) {
    const file = path.resolve(cwd, name)
    t.test(name, {
      // on windows, an aborted read can keep the file open, so the
      // fixture cannot be removed at the end of the test.
      saveFixture: process.platform === 'win32',
    }, async t => {
      t.throws(() => list({ file, sync: true, maxDecompressionRatio: 10 }),
        exceeded, 'sync')
      await t.rejects(list({ file, maxDecompressionRatio: 10 }), exceeded,
        'async')
    })
  }
  t.end()
})

t.test('damaged data is the error of zlib', t => {
  const data = makeTar()
  const cases = [
    ['gzip', zlib.gzipSync(data), {}],
    ['brotli', brotliCompress(data), { brotli: true }],
  ]
  for (const [name, compressed, opt] of cases) {
    t.test(name, t => {
      const bad = Buffer.from(compressed)
      bad.fill(0xff, 8, 30)
      const p = new Parser(opt)
      const errors = []
      p.on('error', er => errors.push(er))
      p.on('entry', entry => entry.resume())
      for (let i = 0; i < bad.length; i += 1000) {
        p.write(bad.slice(i, i + 1000))
      }
      p.end()
      t.equal(errors.length, 1)
      t.match(errors[0], { tarCode: 'TAR_ABORT', message: /^zlib: / })
      t.notMatch(errors[0].message, /ratio/)
      t.end()
    })
  }
  t.end()

  function makeTar () {
    const body = text(100 * 1024)
    return Buffer.concat([
      hdr({ path: 'a.txt', size: 5 }),
      Buffer.from('alpha'),
      pad(5),
      hdr({ path: 'b.txt', size: body.length }),
      body,
      pad(body.length),
      EOA,
    ])
  }
})

t.test('decompression waits while the entry is paused', t => {
  const size = 4 * 1024 * 1024
  const body = text(size)
  const tgz = zlib.gzipSync(Buffer.concat([hdr({ path: 'big', size }), body, EOA]))
  const writes = {
    'one write': [tgz],
    'writes of 64 KiB that do not wait': [],
  }
  for (let i = 0; i < tgz.length; i += 64 * 1024) {
    writes['writes of 64 KiB that do not wait'].push(tgz.slice(i, i + 64 * 1024))
  }
  for (const [name, chunks] of Object.entries(writes)) {
    t.test(name, async t => {
      const p = new Parser()
      p.on('error', er => t.fail(er.message))
      let entry = null
      p.on('entry', e => {
        entry = e
      })
      const returned = chunks.map(chunk => p.write(chunk))
      t.ok(entry, 'the entry is emitted')
      t.notOk(returned.includes(true), 'the writer must wait')
      // Without the fix, all of the body is in the buffer of the entry.
      t.ok(entry.bufferLength < size / 8,
        `the entry has ${entry.bufferLength} bytes in its buffer`)

      const drained = new Promise(res => p.once('drain', res))
      const ended = new Promise(res => p.once('end', res))
      const parts = []
      entry.on('data', c => parts.push(c))
      await settle(drained)
      p.end()
      await settle(ended)
      t.equal(Buffer.compare(Buffer.concat(parts), body), 0,
        'the entry has all of its data, in order')
    })
  }
  t.end()
})

t.test('entries of size zero do not pile up', t => {
  const n = 20000
  const blocks = []
  for (let i = 0; i < n; i++) {
    blocks.push(hdr({ path: 'f' + i, size: 0 }))
  }
  const raw = Buffer.concat(blocks.concat([EOA]))
  const cases = {
    'not compressed': raw,
    gzip: zlib.gzipSync(raw),
    brotli: brotliCompress(raw),
  }
  for (const [name, data] of Object.entries(cases)) {
    t.test(name, async t => {
      let made = 0
      class CountingEntry extends ReadEntry {
        constructor (header, ex, gex) {
          super(header, ex, gex)
          made++
        }
      }
      const P = t.mock('../lib/parse.js', {
        '../lib/read-entry.js': CountingEntry,
      })
      const p = new P(name === 'brotli' ? { brotli: true } : {})
      p.on('error', er => t.fail(er.message))
      const held = []
      const hold = e => held.push(e)
      p.on('entry', hold)
      p.write(data)
      // The reader did not take the first entry.
      t.equal(held.length, 1)
      t.ok(made <= 3, `${made} entries are made before the reader reads`)

      const ended = new Promise(res => p.once('end', res))
      let read = held.length
      p.removeListener('entry', hold)
      p.on('entry', e => {
        read++
        e.resume()
      })
      held[0].resume()
      p.end()
      await settle(ended)
      t.equal(made, n)
      t.equal(read, n)
    })
  }
  t.end()
})

t.test('extract an archive with backpressure', async t => {
  const size = 2 * 1024 * 1024
  const body = text(size)
  const blocks = [hdr({ path: 'big', size }), body]
  const n = 300
  for (let i = 0; i < n; i++) {
    blocks.push(hdr({ path: 'empty-' + i, size: 0 }))
  }
  blocks.push(hdr({ path: 'last.txt', size: 4 }), Buffer.from('last'), pad(4))
  blocks.push(EOA)
  const tgz = zlib.gzipSync(Buffer.concat(blocks))
  const cwd = t.testdir({})
  await settle(new Promise((res, rej) => {
    const u = new Unpack({ cwd })
    u.on('error', rej)
    u.on('close', res)
    for (let i = 0; i < tgz.length; i += 64 * 1024) {
      u.write(tgz.slice(i, i + 64 * 1024))
    }
    u.end()
  }))
  t.equal(Buffer.compare(fs.readFileSync(path.resolve(cwd, 'big')), body), 0)
  t.equal(fs.readdirSync(cwd).length, n + 2)
  t.equal(fs.readFileSync(path.resolve(cwd, 'last.txt'), 'utf8'), 'last')
})
