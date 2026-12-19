const t = require('tap')

// load up the posix and windows versions of the reserver
if (process.platform === 'win32') {
  process.env.TESTING_TAR_FAKE_PLATFORM = 'posix'
}
const pathReservations = t.mock('../lib/path-reservations.js', {
  path: require('path').posix,
})
const { reserve } = pathReservations()
delete process.env.TESTING_TAR_FAKE_PLATFORM
if (process.platform !== 'win32') {
  process.env.TESTING_TAR_FAKE_PLATFORM = 'win32'
}
const { reserve: winReserve } = t.mock('../lib/path-reservations.js', {
  path: require('path').win32,
})()

t.test('basic race', t => {
  // simulate the race conditions we care about
  let didFile = false
  const file = done => {
    t.equal(didFile, false, 'only call file once')
    didFile = true
    t.equal(didLink, false, 'do file before link')
    setTimeout(done)
  }

  let didLink = false
  const link = done => {
    t.equal(didLink, false, 'only call once')
    t.equal(didFile, true, 'do file before link')
    didLink = true
    // make sure this one is super duper cleared lol
    // the subsequent calls are no-ops, but verify as much
    done()
    done()
    done()
  }

  let didDir = false
  const dir = done => {
    t.equal(didDir, false, 'only do dir once')
    t.equal(didLink, true, 'do link before dir')
    didDir = true
    done()
  }

  let didDir2 = false
  const dir2 = done => {
    t.equal(didDir, true, 'did dir before dir2')
    t.equal(didDir2, false, 'only do dir2 once')
    didDir2 = true
    done()
  }

  let didDir3 = false
  const dir3 = done => {
    t.equal(didDir2, true, 'did dir2 before dir3')
    t.equal(didDir3, false, 'only do dir3 once')
    didDir3 = true
    done()
    t.end()
  }

  t.ok(reserve(['a/b/c/d'], file), 'file starts right away')
  t.notOk(reserve(['a/B/c////D', 'a/b/e'], link), 'link waits')
  t.notOk(reserve(['a/b/e/f'], dir), 'dir waits')
  t.notOk(reserve(['a/b'], dir2), 'dir2 waits')
  t.notOk(reserve(['a/b/x'], dir3), 'dir3 waits')
})

t.test('unicode shenanigans', t => {
  const e1 = Buffer.from([0xc3, 0xa9])
  const e2 = Buffer.from([0x65, 0xcc, 0x81])
  let didCafe1 = false
  const cafe1 = done => {
    t.equal(didCafe1, false, 'did cafe1 only once')
    t.equal(didCafe2, false, 'did cafe1 before cafe2')
    didCafe1 = true
    setTimeout(done)
  }
  let didCafe2 = false
  const cafe2 = done => {
    t.equal(didCafe1, true, 'did cafe1 before cafe2')
    t.equal(didCafe2, false, 'did cafe2 only once')
    didCafe2 = true
    done()
    t.end()
  }
  const cafePath1 = `c/a/f/${e1}`
  const cafePath2 = `c/a/f/${e2}`
  t.ok(reserve([cafePath1], cafe1))
  t.notOk(reserve([cafePath2], cafe2))
})

t.test('case folding shenanigans', t => {
  // case-insensitive filesystems (eg, macOS APFS) fold ligatures and other
  // special-cased characters, so U+FB00 (latin small ligature ff) and 'ff'
  // refer to the same file
  t.plan(6)
  let didLig = false
  let didExpanded = false
  const lig = done => {
    t.equal(didLig, false, 'did lig only once')
    t.equal(didExpanded, false, 'did lig before expanded')
    didLig = true
    setTimeout(done)
  }
  const expanded = done => {
    t.equal(didLig, true, 'did lig before expanded')
    t.equal(didExpanded, false, 'did expanded only once')
    didExpanded = true
    done()
  }
  t.ok(reserve(['l/i/g/\ufb00'], lig), 'ligature starts right away')
  t.notOk(reserve(['l/i/g/ff'], expanded), 'expansion waits for ligature')
})

t.test('absolute paths and trailing slash', t => {
  let calledA1 = false
  let calledA2 = false
  const a1 = done => {
    t.equal(calledA1, false, 'called a1 only once')
    t.equal(calledA2, false, 'called a1 before 2')
    calledA1 = true
    setTimeout(done)
  }
  const a2 = done => {
    t.equal(calledA1, true, 'called a1 before 2')
    t.equal(calledA2, false, 'called a2 only once')
    calledA2 = true
    done()
    if (calledR2) {
      t.end()
    }
  }
  let calledR1 = false
  let calledR2 = false
  const r1 = done => {
    t.equal(calledR1, false, 'called r1 only once')
    t.equal(calledR2, false, 'called r1 before 2')
    calledR1 = true
    setTimeout(done)
  }
  const r2 = done => {
    t.equal(calledR1, true, 'called r1 before 2')
    t.equal(calledR2, false, 'called r1 only once')
    calledR2 = true
    done()
    if (calledA2) {
      t.end()
    }
  }
  t.ok(reserve(['/p/a/t/h'], a1))
  t.notOk(reserve(['/p/a/t/h/'], a2))
  t.ok(reserve(['p/a/t/h'], r1))
  t.notOk(reserve(['p/a/t/h/'], r2))
})

t.test('on windows, everything collides with everything', t => {
  const reserve = winReserve
  let called1 = false
  let called2 = false
  const f1 = done => {
    t.equal(called1, false, 'only call 1 once')
    t.equal(called2, false, 'call 1 before 2')
    called1 = true
    setTimeout(done)
  }
  const f2 = done => {
    t.equal(called1, true, 'call 1 before 2')
    t.equal(called2, false, 'only call 2 once')
    called2 = true
    done()
    t.end()
  }
  t.equal(reserve(['some/path'], f1), true)
  t.equal(reserve(['other/path'], f2), false)
})

t.test('the root waits for a task below it, and the reverse', t => {
  const { reserve } = pathReservations()
  const log = []
  const task = name => done => {
    log.push(`${name} start`)
    setTimeout(() => {
      log.push(`${name} end`)
      done()
      if (name === 'after') {
        t.strictSame(log, [
          'below start',
          'below end',
          'root start',
          'root end',
          'after start',
          'after end',
        ])
        t.end()
      }
    })
  }
  t.equal(reserve(['/a/b'], task('below')), true, 'below starts right away')
  t.equal(reserve(['/'], task('root')), false, 'root waits for below')
  t.equal(reserve(['/c'], task('after')), false, 'after waits for root')
})

// A path uses memory for its own parts, and not for each of its
// parent paths. GHSA-7c32-79xj-j3jp.
t.test('long paths with many parts use little memory', t => {
  const { reserve } = pathReservations()
  const path = i =>
    Array.from({ length: 1024 }, () => `${i}`.padEnd(31, 'b')).join('/')
  const dones = []
  const before = process.memoryUsage().heapUsed
  for (let i = 0; i < 16; i++) {
    t.equal(reserve([path(i)], done => dones.push(done)), true,
      `path ${i} starts right away`)
  }
  const used = process.memoryUsage().heapUsed - before
  dones.forEach(done => done())
  // 16 paths of 32 KiB. A string for each parent path of each one
  // would be more than 250 MiB.
  t.ok(used < 64 * 1024 * 1024, `${used} bytes`)
  t.end()
})

t.test('released paths can be reserved again', t => {
  const { reserve } = pathReservations()
  const order = []
  const a = done => {
    order.push('a')
    done()
  }
  const ab = done => {
    order.push('ab')
    done()
  }
  const abc = done => {
    order.push('abc')
    setTimeout(done)
  }
  const ab2 = done => {
    order.push('ab2')
    done()
    t.strictSame(order, ['a', 'ab', 'abc', 'ab2'])
    t.end()
  }
  t.equal(reserve(['a', 'a/b'], a), true, 'a and a/b start right away')
  t.equal(reserve(['a/b'], ab), true, 'a/b starts again once released')
  t.equal(reserve(['a/b/c'], abc), true, 'a/b/c starts once a/b released')
  t.equal(reserve(['a/b'], ab2), false, 'a/b waits for a/b/c')
})
