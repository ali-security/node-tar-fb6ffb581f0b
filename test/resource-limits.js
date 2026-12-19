'use strict'
/* global WeakRef */

// A small archive must not use memory or CPU without limit, stop
// the extraction, or crash the process. GHSA-343g-5v7x-x325,
// GHSA-7c32-79xj-j3jp, GHSA-98v3-7xjr-fg83, GHSA-25mm-r35j-6hgm,
// GHSA-72fp-85cc-g945, GHSA-9239-v992-p74f.
const t = require('tap')
const fs = require('fs')
const { resolve } = require('path')
const { setFlagsFromString } = require('v8')
const { runInNewContext } = require('vm')
const Header = require('../lib/header.js')
const Parser = require('../lib/parse.js')
const pathReservations = require('../lib/path-reservations.js')
const Unpack = require('../lib/unpack.js')
const UnpackSync = Unpack.Sync

// Without the fix, some of these archives make the extraction stall.
// Keep a timer, so that a stall fails the test instead of letting the
// process exit before the other tests run.
const STALL_TIMEOUT = 10000

const ent = (h, body = '') => {
  const data = Buffer.from(body)
  const block = Buffer.alloc(512)
  new Header(Object.assign({ mode: 0o644 }, h, { size: data.length }))
    .encode(block)
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([block, data, pad])
}
const longLink = name =>
  ent({ path: '././@LongLink', type: 'NextFileHasLongLinkpath' }, name + '\0')
const longPath = name =>
  ent({ path: '././@LongLink', type: 'NextFileHasLongPath' }, name + '\0')
const EOA = Buffer.alloc(1024)

const unpack = (t, chunks, sync, opt = {}) =>
  new Promise((res, rej) => {
    const cwd = opt.cwd || t.testdir()
    const warnings = []
    const U = sync ? UnpackSync : Unpack
    const u = new U(Object.assign({}, opt, {
      cwd,
      onwarn: (code, message) => {
        warnings.push([code, String(message)])
      },
    }))
    const timer = setTimeout(() => {
      rej(new Error('the extraction stalled'))
    }, STALL_TIMEOUT)
    u.on('error', er => {
      clearTimeout(timer)
      rej(er)
    })
    u.on('end', () => {
      clearTimeout(timer)
      res({ cwd, warnings })
    })
    u.end(Buffer.concat(chunks.concat([EOA])))
  })

for (const sync of [false, true]) {
  t.test(sync ? 'sync' : 'async', t => {
    t.test('reject a linkpath that is too deep', async t => {
      const { cwd, warnings } = await unpack(t, [
        longLink('a/'.repeat(1024) + 'x'),
        ent({ path: 'ln', type: 'SymbolicLink', linkpath: 'p' }),
      ], sync)
      t.strictSame(warnings, [
        ['TAR_ENTRY_ERROR', 'linkpath excessively deep'],
      ])
      t.strictSame(fs.readdirSync(cwd), [])
    })

    t.test('reject a linkpath that is too long', async t => {
      const { cwd, warnings } = await unpack(t, [
        longLink('a'.repeat(32769)),
        ent({ path: 'ln', type: 'SymbolicLink', linkpath: 'p' }),
      ], sync)
      t.strictSame(warnings, [
        ['TAR_ENTRY_ERROR', 'linkpath excessively long'],
      ])
      t.strictSame(fs.readdirSync(cwd), [])
    })

    t.test('reject a path that is too long', async t => {
      const { cwd, warnings } = await unpack(t, [
        longPath(('a'.repeat(99) + '/').repeat(400) + 'x'),
        ent({ path: 'f', type: 'File' }),
      ], sync)
      t.strictSame(warnings, [
        ['TAR_ENTRY_ERROR', 'path excessively long'],
      ])
      t.strictSame(fs.readdirSync(cwd), [])
    })

    const related = {
      'a link to its parent directory': {
        path: 'a/b',
        type: 'Link',
        linkpath: 'a',
      },
      'a symlink to its child': {
        path: 'a',
        type: 'SymbolicLink',
        linkpath: 'a/b',
      },
      'a symlink to its parent directory': {
        path: 'a/b',
        type: 'SymbolicLink',
        linkpath: 'a',
      },
      'a symlink to its own path': {
        path: 'a',
        type: 'SymbolicLink',
        linkpath: './a',
      },
    }
    for (const [name, header] of Object.entries(related)) {
      t.test(`extraction continues after ${name}`, async t => {
        const { cwd } = await unpack(t, [
          ent(header),
          ent({ path: 'after.txt', type: 'File' }, 'ok'),
        ], sync)
        t.equal(fs.readFileSync(resolve(cwd, 'after.txt'), 'utf8'), 'ok')
      })
    }

    t.test('the stream ends after an entry that fails', async t => {
      const { cwd, warnings } = await unpack(t, [
        ent({ path: 'l', type: 'Link', linkpath: 'missing' }),
        ent({ path: 'after.txt', type: 'File' }, 'ok'),
      ], sync)
      t.equal(warnings.length, 1)
      t.equal(warnings[0][0], 'TAR_ENTRY_ERROR')
      t.match(warnings[0][1], /^ENOENT/)
      t.equal(fs.readFileSync(resolve(cwd, 'after.txt'), 'utf8'), 'ok')
    })

    t.test('the stream ends after an entry that is skipped', async t => {
      const cwd = t.testdir({ f: 'old' })
      const { warnings } = await unpack(t, [
        ent({ path: 'f', type: 'File' }, 'new'),
      ], sync, { cwd, keep: true })
      t.strictSame(warnings, [])
      t.equal(fs.readFileSync(resolve(cwd, 'f'), 'utf8'), 'old')
    })

    t.end()
  })
}

t.test('a reservation is released when its work is done', {
  skip: typeof WeakRef === 'undefined' && 'WeakRef is not available',
}, async t => {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc')
  const { reserve } = pathReservations()
  let ref
  let seen
  await new Promise(res => {
    const held = { big: new Array(1000).fill('x') }
    ref = new WeakRef(held)
    reserve(['a/b', 'a/c'], done => {
      seen = held.big.length
      done()
      res()
    })
  })
  t.equal(seen, 1000)
  // Let the promise callbacks drop their references.
  await new Promise(res => setTimeout(res, 10))
  gc()
  t.ok(ref)
  t.equal(ref.deref(), undefined)
  // The reservation system still works.
  const order = []
  reserve(['a/b'], done => {
    order.push(1)
    done()
  })
  t.strictSame(order, [1])
})

t.test('the parser keeps no data after the end of the archive', t => {
  const p = new Parser()
  const entries = []
  p.on('entry', e => {
    entries.push(e.path)
    e.resume()
  })
  p.write(Buffer.concat([ent({ path: 'f', type: 'File' }), EOA]))
  const filler = Buffer.alloc(64 * 1024, 1)
  for (let i = 0; i < 16; i++) {
    p.write(filler)
  }
  const kept = Object.getOwnPropertySymbols(p)
    .map(s => p[s])
    .filter(v => Buffer.isBuffer(v))
  t.strictSame(kept, [])
  p.end()
  t.strictSame(entries, ['f'])
  t.end()
})

t.test('brotli data on a runtime with no brotli support is an error', t => {
  const minizlib = require('minizlib')
  class BrotliDecompress {
    constructor () {
      throw new TypeError('Compression method not supported')
    }
  }
  const MockParser = t.mock('../lib/parse.js', {
    minizlib: Object.assign({}, minizlib, { BrotliDecompress }),
  })
  const p = new MockParser({ brotli: true })
  const errors = []
  p.on('error', er => errors.push(er))
  // Enough bytes to choose a format.
  const data = Buffer.alloc(512)
  data.set([0x28, 0xb5, 0x2f, 0xfd])
  t.doesNotThrow(() => p.end(data))
  t.match(errors, [{ message: 'Compression method not supported' }])
  t.equal(errors.length, 1)
  t.end()
})
