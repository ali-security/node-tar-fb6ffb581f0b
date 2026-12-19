'use strict'
// The parser must read an archive in the same way as other tar
// programs, so that a check of the archive with one tool holds for
// the other. These cases come from security reports.
const t = require('tap')
const fs = require('fs')
const path = require('path')
const create = require('../lib/create.js')
const Header = require('../lib/header.js')
const list = require('../lib/list.js')
const Parser = require('../lib/parse.js')
const Pax = require('../lib/pax.js')

const hdr = h => {
  const block = Buffer.alloc(512)
  new Header({ mode: 0o644, size: 0, uid: 501, ...h }).encode(block)
  return block
}
const pad = data =>
  Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])
const ent = (h, body) => {
  const data = Buffer.from(body || '')
  return Buffer.concat([hdr({ size: data.length, ...h }), pad(data)])
}
const file = (p, body) => ent({ path: p, type: 'File' }, body)
// One PAX record: "<length> <key>=<value>\n"
const rec = (k, v) => {
  const tail = Buffer.from(` ${k}=${v}\n`)
  let n = tail.length + 1
  while (String(n).length + tail.length !== n) {
    n = String(n).length + tail.length
  }
  return Buffer.concat([Buffer.from(String(n)), tail])
}
const pax = (kv, global) =>
  ent(
    {
      path: 'PaxHeader/p',
      type: global ? 'GlobalExtendedHeader' : 'ExtendedHeader',
    },
    Buffer.concat(kv.map(([k, v]) => rec(k, v))),
  )
const longPath = name =>
  ent({ path: '././@LongLink', type: 'NextFileHasLongPath' }, name + '\0')
const longLink = name =>
  ent(
    { path: '././@LongLink', type: 'NextFileHasLongLinkpath' },
    name + '\0',
  )
const EOA = Buffer.alloc(1024)

const parse = (chunks, strict) =>
  new Promise((res, rej) => {
    const entries = []
    const warnings = []
    const p = new Parser({
      strict: !!strict,
      onwarn: (code, message) => {
        warnings.push([code, String(message)])
      },
      onentry: e => {
        entries.push({
          path: e.path,
          size: e.size,
          linkpath: e.linkpath,
          uid: e.uid,
          mtime: e.mtime,
        })
        e.resume()
      },
    })
    p.on('error', rej)
    p.on('end', () => res({ entries, warnings }))
    p.end(Buffer.concat(chunks.concat([EOA])))
  })
const paths = chunks =>
  parse(chunks).then(({ entries }) => entries.map(e => e.path))

// tap's t.match does a substring match on strings, so compare the
// fields of each entry exactly.
const fields = (entries, keys) =>
  entries.map(e => keys.map(k => e[k]))

// The Pax class drops a zero size (`obj.size || null`), so a PAX
// size=0 is a no-op here. A size above maxMetaEntrySize (1 MiB) is the
// vector that reaches a meta entry: the parser would skip that meta
// entry, and lose the name or the fields that it carries.
const BIG = 1024 * 1024 + 1

t.test('pending PAX fields apply to the next file entry only', t => {
  t.test('PAX size=0 does not change a GNU long name entry', async t => {
    t.strictSame(
      await paths([
        pax([['size', '0']]),
        hdr({
          path: '././@LongLink',
          type: 'NextFileHasLongPath',
          size: 512,
        }),
        hdr({ path: 'payload-only.txt', type: 'File' }),
        file('real.txt'),
      ]),
      ['payload-only.txt'],
    )
  })

  t.test('a large PAX size does not drop a GNU long name', async t => {
    const size = BIG
    const { entries } = await parse([
      pax([['size', String(size)]]),
      longPath('long-name.txt'),
      file('raw-name.txt', 'a'.repeat(size)),
    ])
    t.strictSame(fields(entries, ['path', 'size']), [
      ['long-name.txt', size],
    ])
  })

  const types = [
    'ExtendedHeader',
    'GlobalExtendedHeader',
    'NextFileHasLongLinkpath',
  ]
  for (const type of types) {
    t.test(`PAX size=0 does not change a ${type} entry`, async t => {
      t.strictSame(
        await paths([
          pax([['size', '0']]),
          hdr({ path: 'meta', type, size: 512 }),
          // The body of the meta entry. It is an entry if the parser
          // uses the PAX size for the meta entry.
          hdr({ path: 'hidden.txt', type: 'File' }),
          ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
        ]),
        ['l'],
      )
    })
  }

  t.test('a large PAX size does not drop a PAX header', async t => {
    const { entries } = await parse([
      pax([['size', String(BIG)]]),
      pax([['path', 'from-pax.txt']]),
      file('raw-name.txt', 'a'.repeat(BIG)),
    ])
    t.strictSame(fields(entries, ['path', 'size']), [
      ['from-pax.txt', BIG],
    ])
  })

  t.test('a large PAX size does not drop a global header', async t => {
    const { entries } = await parse([
      pax([['size', String(BIG)]]),
      pax([['uid', '7']], true),
      file('f', 'a'.repeat(BIG)),
    ])
    t.strictSame(fields(entries, ['path', 'size', 'uid']), [
      ['f', BIG, 7],
    ])
  })

  t.test('a large PAX size does not drop a GNU long linkpath', async t => {
    const { entries } = await parse([
      pax([['size', String(BIG)]]),
      longLink('gnu-target'),
      ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }, 'a'.repeat(BIG)),
    ])
    t.strictSame(fields(entries, ['path', 'linkpath']), [
      ['l', 'gnu-target'],
    ])
  })

  t.test('a local size wins over a global size', async t => {
    const { entries } = await parse([
      pax([['size', '512']]),
      pax([['size', '0']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 512 }),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ])
    t.strictSame(fields(entries, ['path', 'size']), [['carrier.txt', 512]])
  })

  t.test('a local size wins over a non-zero global size', async t => {
    const { entries } = await parse([
      pax([['size', '1024']]),
      pax([['size', '512']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 1024 }),
      Buffer.alloc(512, 'x'),
      // The body of carrier.txt. It is an entry if the global size wins.
      hdr({ path: 'hidden.txt', type: 'File' }),
    ])
    t.strictSame(fields(entries, ['path', 'size']), [['carrier.txt', 1024]])
  })

  const repack = async (t, chunks) => {
    const dir = t.testdir()
    const input = path.resolve(dir, 'in.tar')
    const output = path.resolve(dir, 'out.tar')
    fs.writeFileSync(input, Buffer.concat(chunks.concat([EOA])))
    const seen = []
    await create(
      {
        file: output,
        filter: p => {
          seen.push(p)
          return p !== 'hidden.txt'
        },
      },
      ['@' + input],
    )
    const written = []
    await list({ file: output, onentry: e => written.push(e.path) })
    return { seen, written }
  }

  t.test('a filter sees each entry that a repack writes', async t => {
    const { seen, written } = await repack(t, [
      pax([['size', '512']]),
      pax([['size', '0']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 512 }),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ])
    t.strictSame(seen, ['carrier.txt'])
    t.strictSame(written, ['carrier.txt'])
  })

  t.test('repack with a non-zero global size', async t => {
    const { seen, written } = await repack(t, [
      pax([['size', '1024']]),
      pax([['size', '512']], true),
      hdr({ path: 'carrier.txt', type: 'File', size: 1024 }),
      Buffer.alloc(512, 'x'),
      hdr({ path: 'hidden.txt', type: 'File' }),
    ])
    t.strictSame(seen, ['carrier.txt'])
    t.strictSame(written, ['carrier.txt'])
  })

  t.test('a local value wins over a global value', async t => {
    const { entries } = await parse([
      pax([['uid', '1']]),
      pax([['uid', '2']], true),
      file('f'),
    ])
    t.strictSame(fields(entries, ['path', 'uid']), [['f', 1]])
  })

  t.test('a global linkpath is ignored', async t => {
    const { entries } = await parse([
      pax([['linkpath', '../../etc/passwd']], true),
      file('f'),
      ent({ path: 'l', type: 'SymbolicLink', linkpath: 'safe' }),
    ])
    // 6.x reads an empty linkpath field of a File as ''
    t.strictSame(fields(entries, ['path', 'linkpath']), [
      ['f', ''],
      ['l', 'safe'],
    ])
  })

  t.end()
})

t.test('PAX records are framed by their length', t => {
  t.test('a newline in a value does not start a record', async t => {
    t.strictSame(
      await paths([
        pax([['comment', 'x\n24 path=forged-name.txt']]),
        file('carrier.txt', 'DATA'),
      ]),
      ['carrier.txt'],
    )
  })

  t.test('a path with a newline survives encode and parse', t => {
    const p = 'é\n21 path=package.json\n'
    const parsed = Pax.parse(new Pax({ path: p }).encodeBody())
    t.equal(parsed.path, p)
    t.end()
  })

  const bodies = {
    'no length': 'path=a\n',
    'length too long': '99 path=a\n',
    'length too short': '3 path=a\n',
    'no newline at the end of the record': '9 path=ab',
  }
  for (const [name, body] of Object.entries(bodies)) {
    t.test(`stop at a record with ${name}`, t => {
      const parsed = Pax.parse(
        rec('comment', 'ok') + body + rec('path', 'later'),
      )
      t.equal(parsed.comment, 'ok')
      // 6.x Pax fields are null when unset
      t.equal(parsed.path, null)
      t.end()
    })
  }

  t.end()
})

t.test('a NUL ends a name, also before a line break', t => {
  for (const br of ['\n', '\r', ' ', ' ']) {
    const name = `a\0b${br}c\0d`
    const code = br.codePointAt(0).toString(16)
    t.test(`GNU long path, break U+${code}`, async t => {
      t.strictSame(await paths([longPath(name), file('f')]), ['a'])
    })
    t.test(`GNU long linkpath, break U+${code}`, async t => {
      const { entries } = await parse([
        longLink(name),
        ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
      ])
      t.strictSame(fields(entries, ['path', 'linkpath']), [['l', 'a']])
    })
    t.test(`PAX path, break U+${code}`, async t => {
      t.strictSame(await paths([pax([['path', name]]), file('f')]), ['a'])
    })
    t.test(`PAX linkpath, break U+${code}`, async t => {
      const { entries } = await parse([
        pax([['linkpath', name]]),
        ent({ path: 'l', type: 'SymbolicLink', linkpath: 'x' }),
      ])
      t.strictSame(fields(entries, ['path', 'linkpath']), [['l', 'a']])
    })
    t.test(`ustar name, break U+${code}`, async t => {
      const block = hdr({ path: 'f', type: 'File' })
      block.write(name, 0)
      // write the checksum again for the new name
      block.fill(' ', 148, 156)
      const sum = block.reduce((a, b) => a + b, 0)
      block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
      t.strictSame(await paths([block]), ['a'])
    })
  }
  t.end()
})

t.test('PAX numbers are decimal digits only', t => {
  t.test('a size with a leading zero is decimal', async t => {
    const { entries } = await parse([
      pax([['size', '0512']]),
      hdr({ path: 'README.md', type: 'File' }),
      hdr({ path: 'cover', type: 'File' }),
    ])
    t.strictSame(fields(entries, ['path', 'size']), [['README.md', 512]])
  })

  for (const v of ['Infinity', '1e30', '-5', '1.5', 'abc', '0x10', '']) {
    t.test(`ignore uid=${JSON.stringify(v)}`, async t => {
      const { entries } = await parse([pax([['uid', v]]), file('f')])
      t.strictSame(fields(entries, ['path', 'uid']), [['f', 501]])
    })
  }

  for (const v of ['9007199254740993', '1e3', '0x200', '-512']) {
    t.test(`ignore size=${JSON.stringify(v)}`, async t => {
      const { entries } = await parse([
        pax([['size', v]]),
        file('f', 'body'),
      ])
      t.strictSame(fields(entries, ['path', 'size']), [['f', 4]])
    })
  }

  t.test('ignore a time that is not a number', async t => {
    const mtime = new Date('2001-02-03T04:05:06Z')
    const { entries } = await parse([
      pax([['mtime', 'abc']]),
      ent({ path: 'f', type: 'File', mtime }),
    ])
    t.equal(entries.length, 1)
    t.equal(entries[0].path, 'f')
    t.type(entries[0].mtime, Date)
    t.equal(entries[0].mtime.getTime(), mtime.getTime())
  })

  t.test('ignore a time that is not a number, Pax.parse', t => {
    const parsed = Pax.parse(
      rec('atime', 'abc') + rec('mtime', 'NaN') + rec('ctime', '1e400'),
      null, false)
    t.equal(parsed.atime, null)
    t.equal(parsed.mtime, null)
    t.equal(parsed.ctime, null)
    t.end()
  })

  t.test('repack an archive that has uid=Infinity', async t => {
    const dir = t.testdir()
    const input = path.resolve(dir, 'in.tar')
    const output = path.resolve(dir, 'out.tar')
    fs.writeFileSync(
      input,
      Buffer.concat([
        pax([['uid', 'Infinity']]),
        file('a.txt', 'hello'),
        EOA,
      ]),
    )
    await create({ file: output }, ['@' + input])
    const written = []
    await list({ file: output, onentry: e => written.push(e.path) })
    t.strictSame(written, ['a.txt'])
  })

  t.end()
})

t.test('an entry after a lone null block', t => {
  const chunks = [
    file('index.js', 'first\n'),
    Buffer.alloc(512),
    file('index.js', 'second\n'),
  ]
  t.test('is read, with a warning', async t => {
    const { entries, warnings } = await parse(chunks)
    t.strictSame(fields(entries, ['path', 'size']), [
      ['index.js', 6],
      ['index.js', 7],
    ])
    t.strictSame(warnings, [
      ['TAR_BAD_ARCHIVE', 'entry after a lone null block'],
    ])
  })
  t.test('is an error in strict mode', t =>
    t.rejects(parse(chunks, true), {
      message: 'TAR_BAD_ARCHIVE: entry after a lone null block',
      tarCode: 'TAR_BAD_ARCHIVE',
    }))
  t.test('two null blocks still end the archive', async t => {
    const { entries, warnings } = await parse([
      file('index.js', 'first\n'),
      Buffer.alloc(1024),
      file('index.js', 'second\n'),
    ])
    t.strictSame(fields(entries, ['path', 'size']), [['index.js', 6]])
    t.strictSame(warnings, [])
  })
  t.end()
})

t.test('a PAX name wins over a GNU long name', t => {
  const link = ent({ path: 'l', type: 'SymbolicLink', linkpath: 'hdr' })
  t.test('PAX path, then GNU long path', async t => {
    t.strictSame(
      await paths([pax([['path', 'pax']]), longPath('gnu'), file('f')]),
      ['pax'],
    )
  })
  t.test('GNU long path, then PAX path', async t => {
    t.strictSame(
      await paths([longPath('gnu'), pax([['path', 'pax']]), file('f')]),
      ['pax'],
    )
  })
  t.test('PAX linkpath, then GNU long linkpath', async t => {
    const { entries } = await parse([
      pax([['linkpath', 'pax']]),
      longLink('gnu'),
      link,
    ])
    t.strictSame(fields(entries, ['path', 'linkpath']), [['l', 'pax']])
  })
  t.test('GNU long linkpath, then PAX linkpath', async t => {
    const { entries } = await parse([
      longLink('gnu'),
      pax([['linkpath', 'pax']]),
      link,
    ])
    t.strictSame(fields(entries, ['path', 'linkpath']), [['l', 'pax']])
  })
  t.test('GNU long path with a PAX header that has no path', async t => {
    t.strictSame(
      await paths([pax([['uid', '7']]), longPath('gnu'), file('f')]),
      ['gnu'],
    )
  })
  t.end()
})
