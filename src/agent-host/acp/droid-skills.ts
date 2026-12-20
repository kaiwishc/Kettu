import { open, readdir } from 'node:fs/promises'
import path from 'node:path'
import { frontmatter } from '../marketplace/frontmatter'

const SKILL_FILE = 'SKILL.md'
const SKILL_FRONTMATTER_BYTES = 16 * 1024

/**
 * Bundled built-in skills shipped inside the Factory Droid binary (no `SKILL.md` on disk).
 * Verified from `droid exec --output-format acp-daemon` (v1.36.0) in a clean working directory.
 */
export const DROID_BUILTIN_SKILLS: ReadonlySet<string> = new Set([
  'deliver',
  'excel',
  'fix-pull-request',
  'incident',
  'init',
  'install-code-review',
  'install-qa',
  'install-triage',
  'install-wiki',
  'migrate',
  'pdf-document',
  'powerpoint',
  'review',
  'security-review',
  'session-navigation',
  'setup-environment',
  'shared-context',
  'simplify',
  'suggest-automations',
  'wiki',
  'wiki-video-gen',
  'word-document',
])

async function readHead(file: string): Promise<string | null> {
  let handle
  try {
    handle = await open(file, 'r')
    if (!(await handle.stat()).isFile()) return null
    const buf = Buffer.alloc(SKILL_FRONTMATTER_BYTES)
    const { bytesRead } = await handle.read(buf, 0, SKILL_FRONTMATTER_BYTES, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

/**
 * Scans project-level and user-level Factory Droid skill directories on disk and returns
 * the deduplicated set of skill names, preferring frontmatter `name` over directory name.
 */
export async function scanDroidSkillsOnDisk(
  cwd: string,
  home: string,
): Promise<ReadonlySet<string>> {
  const roots = [
    path.join(cwd, '.factory', 'skills'),
    path.join(cwd, '.agents', 'skills'),
    path.join(cwd, '.claude', 'skills'),
    path.join(home, '.factory', 'skills'),
    path.join(home, '.agents', 'skills'),
    path.join(home, '.claude', 'skills'),
  ]
  const names = new Set<string>()
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.')) continue
      const text = await readHead(path.join(root, entry.name, SKILL_FILE))
      if (text === null) continue
      const fields = frontmatter(text)
      const name = (fields.name ?? entry.name).trim() || entry.name
      names.add(name)
    }
  }
  return names
}

/** Merges verified bundled Droid built-in skills with disk-discovered skills. */
export function droidSkillsWithBuiltins(diskSkills?: ReadonlySet<string>): ReadonlySet<string> {
  if (!diskSkills || diskSkills.size === 0) return DROID_BUILTIN_SKILLS
  const merged = new Set(DROID_BUILTIN_SKILLS)
  for (const name of diskSkills) merged.add(name)
  return merged
}
