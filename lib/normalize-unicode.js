// warning: extremely hot code path.
// This has been meticulously optimized for use
// within npm install on large package trees.
// Do not edit without careful benchmarking.
const normalizeCache = Object.create(null)
const { hasOwnProperty } = Object.prototype
// A longer string is not cached. Long paths do not repeat, and the
// cache would keep them for the life of the process.
const MAX_LENGTH = 256
module.exports = s => {
  if (s.length > MAX_LENGTH) {
    return s
      .normalize('NFD')
      .toLocaleLowerCase('en')
      .toLocaleUpperCase('en')
  }
  if (!hasOwnProperty.call(normalizeCache, s)) {
    normalizeCache[s] = s
      .normalize('NFD')
      .toLocaleLowerCase('en')
      .toLocaleUpperCase('en')
  }
  return normalizeCache[s]
}
