// DSH's withFileLock owns these files from exclusive creation (before the PID
// is readable) through release. A .takeover-* claim coordinates writers while
// DSH reclaims an abandoned lock. Neither is safe to move or recreate.
export function isDshWriterLock(name) {
  return /^(?:package|compatibility)\.json\.lock(?:\.takeover-.+)?$/iu.test(name)
}
