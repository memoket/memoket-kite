import { fixtureUuid } from './ids'

export const HOME = '/home/tester'
export const REPO = `${HOME}/work/demo`
const PROJECTS = `${HOME}/.claude/projects`
export const PROJECT = '-home-tester-work-demo'
const SESSION = fixtureUuid(3)
export const MAIN = `${PROJECTS}/${PROJECT}/${SESSION}.jsonl`
export const NOW = Date.parse('2026-11-25T12:00:00.000Z')
export type FakeFile = { text: string; mtimeMs: number }
