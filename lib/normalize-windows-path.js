// on windows, either \ or / are valid directory separators.
// on unix, \ is a valid character in filenames.
// so, on windows, and only on windows, we replace all \ chars with /,
// so that we can use / as our one and only directory separator char.

// always return a string, so that a non-string path or linkpath (such as a
// number from a pax header) cannot reach the path checks.  null and
// undefined pass through, because an entry's linkpath is often null.
const platform = process.env.TESTING_TAR_FAKE_PLATFORM || process.platform
module.exports = platform !== 'win32'
  ? p => (p === null || p === undefined ? p : String(p))
  : p => (p === null || p === undefined ? p : String(p).replace(/\\/g, '/'))
