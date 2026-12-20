import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DROID_BUILTIN_SKILLS,
  droidSkillsWithBuiltins,
  scanDroidSkillsOnDisk,
} from './droid-skills'

const dirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-droid-skills-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('scanDroidSkillsOnDisk', () => {
  it('scans project and user .factory/.agents/.claude skill roots, follows symlinks, prefers frontmatter name, and deduplicates', async () => {
    const root = await makeTempDir()
    const cwd = path.join(root, 'repo')
    const home = path.join(root, 'home')
    const external = path.join(root, 'external-skill')

    const writeSkill = async (dir: string, content: string) => {
      await mkdir(dir, { recursive: true })
      await writeFile(path.join(dir, 'SKILL.md'), content, 'utf8')
    }

    await writeSkill(
      path.join(cwd, '.factory', 'skills', 'folder-a'),
      '---\nname: factory-local\ndescription: local factory\n---\n',
    )
    await writeSkill(
      path.join(cwd, '.agents', 'skills', 'agents-local'),
      '---\ndescription: fallback to folder name\n---\n',
    )
    await writeSkill(
      path.join(cwd, '.claude', 'skills', 'claude-local'),
      '---\nname: claude-local\n---\n',
    )
    await writeSkill(
      path.join(home, '.factory', 'skills', 'dup'),
      '---\nname: factory-local\n---\n',
    )
    await writeSkill(
      path.join(home, '.factory', 'skills', '.hidden'),
      '---\nname: should-skip\n---\n',
    )
    await writeSkill(
      path.join(home, '.agents', 'skills', 'agents-global'),
      '---\nname: agents-global\n---\n',
    )
    await writeSkill(
      path.join(home, '.claude', 'skills', 'claude-global'),
      '---\nname: claude-global\n---\n',
    )
    await writeSkill(external, '---\nname: linked-skill\n---\n')
    await symlink(external, path.join(home, '.factory', 'skills', 'linked'))

    const names = await scanDroidSkillsOnDisk(cwd, home)
    expect([...names].sort()).toEqual([
      'agents-global',
      'agents-local',
      'claude-global',
      'claude-local',
      'factory-local',
      'linked-skill',
    ])
  })

  it('returns an empty set when no skill directories exist', async () => {
    const root = await makeTempDir()
    const names = await scanDroidSkillsOnDisk(path.join(root, 'repo'), path.join(root, 'home'))
    expect(names.size).toBe(0)
  })
})

describe('droidSkillsWithBuiltins', () => {
  it('includes verified bundled Droid skills without tagging unknown non-skill commands', () => {
    const skills = droidSkillsWithBuiltins()
    expect(skills).toBe(DROID_BUILTIN_SKILLS)
    for (const name of ['deliver', 'migrate', 'simplify', 'setup-environment', 'review', 'wiki']) {
      expect(skills.has(name)).toBe(true)
    }
    expect(skills.has('unknown-command')).toBe(false)
    expect(skills.has('plan')).toBe(false)
    expect(skills.has('compact')).toBe(false)
  })

  it('merges disk-discovered skills with bundled built-in Droid skills', () => {
    const skills = droidSkillsWithBuiltins(new Set(['my-custom-skill', 'review']))
    expect(skills.has('my-custom-skill')).toBe(true)
    expect(skills.has('review')).toBe(true)
    expect(skills.has('simplify')).toBe(true)
    expect(skills.has('unknown-command')).toBe(false)
  })
})
