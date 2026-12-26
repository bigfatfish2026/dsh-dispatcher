import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Config, DEFAULT_HANDOFF_POLICY } from '../src/config'
import { HANDOFF_POLICY, apply } from '../src/index'

/**
 * The hand-off text is config now, so these tests pin the two halves of that:
 * the schema default is the shipped wording (with 子会话, no bare "worker"), and
 * whatever the operator writes in cordis.yml is what the model actually reads.
 */

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dispatcher-handoff-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

type PromptAssembly = {
  sections: Array<{ name: string; order?: number; text: string }>
  contexts?: Array<{ name: string; text: string }>
  tools?: unknown[]
}

type AssemblyHook = (
  assembly: PromptAssembly,
  context: unknown,
  next: () => Promise<PromptAssembly>,
) => Promise<PromptAssembly>

/** A host that only has to answer the questions `apply` asks on the prompt path. */
function promptHost(services: Record<string, unknown> = {}) {
  const hooks: AssemblyHook[] = []
  const ctx = {
    agents: { list: () => [], get: () => undefined },
    effect: (callback: () => () => void) => callback(),
    get: (name: string) => services[name],
    on(event: string, listener: unknown) {
      if (event === 'system-prompt/assemble') hooks.push(listener as AssemblyHook)
      return () => {}
    },
    tools: { register: () => () => {}, get: () => undefined },
    logger: { info() {}, warn() {} },
  }
  return { ctx, hooks }
}

/**
 * Run one turn through every installed hook and return the appended section.
 *
 * There is always at least one hook now: the sweep-facts context hook. The
 * hand-off hook only joins when the policy is on, so the two are told apart by
 * what they append, not by how many hooks there are.
 */
async function injectedSection(
  config: Record<string, unknown>,
  options: { agent?: unknown; services?: Record<string, unknown> } = {},
): Promise<string | undefined> {
  const parsed = Config({ stateFile: join(tempDir(), 'tickets.jsonl'), ...config } as never)
  const host = promptHost(options.services)
  apply(host.ctx as never, parsed)
  expect(host.hooks.length).toBeGreaterThan(0)

  const agent = options.agent ?? { session: { header: {} } }
  let assembled: PromptAssembly = { sections: [{ name: 'persona', text: 'base' }], contexts: [], tools: [] }
  for (const hook of host.hooks) {
    const current = assembled
    assembled = await hook(current, { agent }, async () => current)
  }
  return assembled.sections.find((section) => section.name === 'dispatcher:handoff')?.text
}

describe('handoff policy text comes from config', () => {
  it('defaults to the shipped wording, with 子会话 and no bare worker', () => {
    const config = Config({} as never)
    expect(config.handoffPolicyText).toBe(DEFAULT_HANDOFF_POLICY)
    expect(DEFAULT_HANDOFF_POLICY).toContain('子会话')
    expect(DEFAULT_HANDOFF_POLICY).not.toMatch(/worker/i)
    // The alias index.ts kept for callers is the same string, not a copy.
    expect(HANDOFF_POLICY).toBe(DEFAULT_HANDOFF_POLICY)
  })

  it('injects the default wording when nothing is configured', async () => {
    expect(await injectedSection({ handoffPolicy: true })).toBe(DEFAULT_HANDOFF_POLICY)
  })

  it('injects whatever the config says instead of the built-in text', async () => {
    const custom = '【派活规矩】这句是 yml 里改的，代码里没有。'
    const text = await injectedSection({ handoffPolicy: true, handoffPolicyText: custom })
    expect(text).toBe(custom)
    expect(text).not.toContain('子会话')
  })

  it('trims the block scalar a yml multi-line string comes wrapped in', async () => {
    const custom = '  第一行\n第二行\n'
    expect(await injectedSection({ handoffPolicy: true, handoffPolicyText: custom })).toBe('第一行\n第二行')
  })

  it('injects nothing when the text is empty or blank', async () => {
    expect(await injectedSection({ handoffPolicy: true, handoffPolicyText: '' })).toBeUndefined()
    expect(await injectedSection({ handoffPolicy: true, handoffPolicyText: '   \n ' })).toBeUndefined()
  })

  it('injects nothing when handoffPolicy is off, whatever the text says', async () => {
    expect(await injectedSection({ handoffPolicy: false, handoffPolicyText: '不该出现' })).toBeUndefined()
  })

  it('自带档的会话不注主会话话术：判据与 router allow 共用', async () => {
    const agentCtx = { scoped: true }
    const agent = { session: { header: {} }, ctx: agentCtx }
    const text = await injectedSection(
      { handoffPolicy: true },
      {
        agent,
        services: {
          agentPresets: {
            composedPreset: (ctx: unknown) => (ctx === agentCtx ? 't1' : undefined),
          },
        },
      },
    )
    expect(text).toBeUndefined()
  })

  it('旁路会话（side）不注主会话话术', async () => {
    const text = await injectedSection(
      { handoffPolicy: true },
      { agent: { session: { header: { origin: 'side' } } } },
    )
    expect(text).toBeUndefined()
  })

  it('子会话（subagent）不注主会话话术', async () => {
    const text = await injectedSection(
      { handoffPolicy: true },
      { agent: { session: { header: { origin: 'subagent' } } } },
    )
    expect(text).toBeUndefined()
  })

  it('没挂档的会话照旧注入主会话话术', async () => {
    const text = await injectedSection(
      { handoffPolicy: true },
      { services: { agentPresets: { composedPreset: () => undefined } } },
    )
    expect(text).toBe(DEFAULT_HANDOFF_POLICY)
  })
})
