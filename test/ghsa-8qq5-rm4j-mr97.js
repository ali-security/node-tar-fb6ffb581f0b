'use strict'
// GHSA-8qq5-rm4j-mr97: the linkpath of Link and SymbolicLink entries has to
// be sanitized just like the entry path, so that an archive cannot hard link
// to, or point a symbolic link at, anything outside of the extraction dir.
const t = require('tap')
const { parse, resolve } = require('path')
const {
  lstatSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} = require('fs')

const x = require('../lib/extract.js')
const Header = require('../lib/header.js')
const Pax = require('../lib/pax.js')
const normPath = require('../lib/normalize-windows-path.js')

const targetSym = '/some/absolute/path'
const absoluteWithDotDot = '/../a/target'

const secretLinkpath = resolve(t.testdirName, 'secret.txt')
// the root that comes off of the absolute hard link target, which is a
// drive letter rather than '/' on windows.
const secretRoot = normPath(parse(secretLinkpath).root)

const getExploitTar = () => {
  const chunks = []

  // the absolute linkpath goes in a pax header as well, so that it is not
  // truncated to 100 bytes when the test runs in a deeply nested dir.
  chunks.push(new Pax({
    path: 'exploit_hard',
    linkpath: secretLinkpath,
  }).encode())

  const hardHeader = Buffer.alloc(512)
  new Header({
    path: 'exploit_hard',
    type: 'Link',
    size: 0,
    linkpath: secretLinkpath,
  }).encode(hardHeader, 0)
  chunks.push(hardHeader)

  const hardSubHeader = Buffer.alloc(1024)
  new Header({
    path: 'sub/',
    type: 'Directory',
    size: 0,
  }).encode(hardSubHeader, 0)
  new Header({
    path: 'sub/exploit_sub',
    type: 'Link',
    size: 0,
    linkpath: '../secret.txt',
  }).encode(hardSubHeader, 512)
  chunks.push(hardSubHeader)

  const symHeader = Buffer.alloc(512)
  new Header({
    path: 'exploit_sym',
    type: 'SymbolicLink',
    size: 0,
    linkpath: targetSym,
  }).encode(symHeader, 0)
  chunks.push(symHeader)

  const escapeHeader = Buffer.alloc(512)
  new Header({
    path: 'secret.txt',
    type: 'SymbolicLink',
    linkpath: '../secret.txt',
  }).encode(escapeHeader, 0)
  chunks.push(escapeHeader)

  const aDirHeader = Buffer.alloc(512)
  new Header({
    path: 'a/',
    type: 'Directory',
    mode: 0o755,
  }).encode(aDirHeader, 0)
  chunks.push(aDirHeader)

  const absWithDotDotHeader = Buffer.alloc(512)
  new Header({
    path: 'a/link',
    type: 'SymbolicLink',
    linkpath: absoluteWithDotDot,
  }).encode(absWithDotDotHeader, 0)
  chunks.push(absWithDotDotHeader)

  const winAbsWithDotDotHeader = Buffer.alloc(512)
  new Header({
    path: 'a/winrootdotslink',
    type: 'SymbolicLink',
    linkpath: 'c:..\\foo\\bar',
  }).encode(winAbsWithDotDotHeader, 0)
  chunks.push(winAbsWithDotDotHeader)

  const winAbsWithDotDotEscapeHeader = Buffer.alloc(512)
  new Header({
    path: 'a/winrootdotsescapelink',
    type: 'SymbolicLink',
    linkpath: 'c:..\\..\\..\\..\\foo\\bar',
  }).encode(winAbsWithDotDotEscapeHeader, 0)
  chunks.push(winAbsWithDotDotEscapeHeader)

  chunks.push(Buffer.alloc(1024))
  return Buffer.concat(chunks)
}

const dir = t.testdir({
  'secret.txt': 'ORIGINAL DATA',
  'exploit.tar': getExploitTar(),
  out: {},
})

const out = resolve(dir, 'out')
const tarFile = resolve(dir, 'exploit.tar')

const WARNINGS = []
t.before(() => x({
  cwd: out,
  file: tarFile,
  onwarn: (code, message) => WARNINGS.push([code, message]),
}))

// the failed hard link names the paths it tried to link, which differ from
// one run to the next.  The order of the async link error relative to the
// other warnings is not fixed either, so compare them sorted.
const formatWarnings = warnings => warnings.map(([code, message]) => [
  code,
  message.replace(/^ENOENT: no such file or directory, link .*$/,
    'ENOENT: no such file or directory, link'),
]).sort()

t.test('warnings', async t => {
  t.strictSame(formatWarnings(WARNINGS), formatWarnings([
    ['TAR_ENTRY_INFO', `stripping ${secretRoot} from absolute linkpath`],
    ['TAR_ENTRY_ERROR', 'ENOENT: no such file or directory, link'],
    ['TAR_ENTRY_ERROR', "linkpath contains '..'"],
    ['TAR_ENTRY_INFO', 'stripping / from absolute linkpath'],
    ['TAR_ENTRY_ERROR', 'linkpath escapes extraction directory'],
    ['TAR_ENTRY_INFO', 'stripping / from absolute linkpath'],
    ['TAR_ENTRY_INFO', 'stripping c: from absolute linkpath'],
    ['TAR_ENTRY_ERROR', 'linkpath escapes extraction directory'],
  ]))
})

t.test('writefile exploits fail', async t => {
  writeFileSync(resolve(out, 'exploit_hard'), 'OVERWRITTEN')
  t.equal(
    readFileSync(resolve(dir, 'secret.txt'), 'utf8'),
    'ORIGINAL DATA'
  )

  writeFileSync(resolve(out, 'sub/exploit_sub'), 'OVERWRITTEN SUB')
  t.equal(
    readFileSync(resolve(dir, 'secret.txt'), 'utf8'),
    'ORIGINAL DATA'
  )
})

t.test('symlink escapes are sanitized', async t => {
  t.not(readlinkSync(resolve(out, 'exploit_sym')), targetSym)
  t.throws(() => lstatSync(resolve(out, 'secret.txt')), {
    code: 'ENOENT',
  })
})

t.test('absolute symlink with .. has prefix stripped', async t => {
  // windows stores the target of a symlink with \ separators
  t.equal(
    normPath(readlinkSync(resolve(out, 'a/link'))),
    '../a/target',
    'symlink target should be normalized'
  )

  t.equal(
    normPath(readlinkSync(resolve(out, 'a/winrootdotslink'))),
    normPath('..\\foo\\bar'),
    'symlink target should be normalized'
  )
  t.throws(
    () => lstatSync(resolve(out, 'a/winrootdotsescapelink')),
    'escaping symlink is not created'
  )
})
