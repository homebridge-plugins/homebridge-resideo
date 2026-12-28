import { chmodSync, chownSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import process from 'node:process'

/**
 * Write a file which exists through a temporary one, so a power cut can never
 * leave half a file. A link to the file, its permissions and its owner stay as
 * they are.
 */
export function replaceFile(path: string, content: string): void {
  const target = realpathSync(path)
  const { mode, uid, gid } = statSync(target)
  const temporary = `${target}.resideo-${process.pid}.tmp`
  try {
    // Flushed, or the new name can be on the disk before the content is
    writeFileSync(temporary, content, { mode: 0o600, flush: true })
    // As root, the new file would no longer be the one of the Homebridge user
    if (process.getuid?.() === 0) {
      chownSync(temporary, uid, gid)
    }
    chmodSync(temporary, mode & 0o7777)
    renameSync(temporary, target)
  } catch {
    // Some systems do not allow this, such as Docker for a file which is mounted
    // by itself. The new token must be saved all the same.
    rmSync(temporary, { force: true })
    writeFileSync(target, content)
  }
}
