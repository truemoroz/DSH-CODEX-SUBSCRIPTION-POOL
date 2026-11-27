import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import * as piAi from '@deepseek-ai/dsh-llm-pi-ai'
import { OpenAICodexAuth } from '../lib/index.js'

const disposers: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
  vi.restoreAllMocks()
})

function token(id: string) {
  return ['eyJhbGciOiJub25lIn0', Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: id },
  })).toString('base64url'), 'fake'].join('.')
}

type PathOp =
  | { op: 'set'; path: readonly string[]; value: unknown }
  | { op: 'unset'; path: readonly string[] }

function applyOp(target: Record<string, unknown>, op: PathOp) {
  let cursor: Record<string, unknown> = target
  for (let i = 0; i < op.path.length - 1; i += 1) {
    const key = op.path[i]!
    const next = cursor[key]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      cursor[key] = {}
    }
    cursor = cursor[key] as Record<string, unknown>
  }
  const leaf = op.path[op.path.length - 1]!
  if (op.op === 'set') cursor[leaf] = structuredClone(op.value)
  else delete cursor[leaf]
}

async function fixture(options: {
  writable?: boolean
  initialProfile?: Record<string, unknown>
  provideSettings?: boolean
} = {}) {
  const { writable = true, initialProfile = { apiKeyEnv: 'DSH_OPENAI_CODEX_TOKEN', transport: 'sse' }, provideSettings = true } = options
  const home = await mkdtemp(join(tmpdir(), 'codex-models-test-'))
  disposers.push(() => rm(home, { recursive: true, force: true }))
  const path = join(home, 'accounts.json')
  await writeFile(path, JSON.stringify({
    version: 2,
    activeAccountId: 'A',
    accounts: [{ accountId: 'A', access: token('A'), refresh: 'fake-refresh-A', expires: Date.now() + 3600_000 }],
  }))

  const ctx = new Context()
  const values = new Map<string, string>()
  ctx.provide('credentials', {
    resolve: vi.fn(async (key: string) => values.has(key) ? { value: values.get(key), source: 'test' } : undefined),
    set: vi.fn(async (key: string, value: string) => { values.set(key, value) }),
    unset: vi.fn(async (key: string) => { values.delete(key) }),
    readRecord: vi.fn(async () => undefined),
    listRecords: vi.fn(async () => []),
  })
  ctx.provide('web', { registerSearchProvider: () => () => {} })

  let revision = 1
  const settingsDoc: Record<string, unknown> = {
    providers: { 'openai-codex': structuredClone(initialProfile) },
  }
  const mutations: Array<{ ns: string; ops: readonly PathOp[]; expectedRevision: number | undefined }> = []
  if (provideSettings) {
    ctx.provide('settings' as never, {
      writable,
      configure: () => () => {},
      describe: () => [{ ns: 'llm-pi-ai', revision, value: structuredClone(settingsDoc) }],
      mutate: vi.fn(async (ns: string, ops: readonly PathOp[], expectedRevision?: number) => {
        if (expectedRevision !== undefined && expectedRevision !== revision) {
          throw new Error(`Revision mismatch: expected ${expectedRevision}, got ${revision}`)
        }
        mutations.push({ ns, ops: structuredClone(ops), expectedRevision })
        for (const op of ops) applyOp(settingsDoc, op)
        revision += 1
      }),
    } as never)
  }

  const llm = ctx.plugin(LlmRuntime)
  await llm.await()
  disposers.push(() => llm.dispose())
  const adapter = ctx.plugin(piAi, { providers: { 'openai-codex': { apiKeyEnv: 'DSH_OPENAI_CODEX_TOKEN', transport: 'sse' } } })
  await adapter.await()
  disposers.push(() => adapter.dispose())
  const plugin = ctx.plugin(OpenAICodexAuth, { path, preferencesPath: join(home, 'preferences.json') })
  await plugin.await()
  disposers.push(() => plugin.dispose())
  await ctx.openaiCodexAuth.credential()
  return { ctx, auth: ctx.openaiCodexAuth, mutations, settingsDoc }
}

describe('Codex model selection', () => {
  it('lists all built-in Codex models as enabled by default, narrows selection, and resets cleanly when all are re-enabled', async () => {
    const f = await fixture()
    const updatedProviders: string[] = []
    f.ctx.on('llm/models-updated', (provider) => { updatedProviders.push(provider) })

    const initial = await f.auth.account('models', {}) as {
      models: Array<{ id: string; name: string; enabled: boolean }>
      customized: boolean
      writable: boolean
    }
    expect(initial.writable).toBe(true)
    expect(initial.customized).toBe(false)
    expect(initial.models.length).toBeGreaterThanOrEqual(4)
    expect(initial.models.every(model => model.enabled)).toBe(true)
    const ids = initial.models.map(model => model.id)
    expect(ids).toContain('gpt-6.1-sol')
    expect(ids).toContain('gpt-6-sol')

    const narrowed = await f.auth.account('set-models', { modelIds: ['gpt-6.1-sol', 'gpt-6-sol'] }) as {
      ok: boolean
      models: Array<{ id: string; enabled: boolean }>
      customized: boolean
    }
    expect(narrowed.ok).toBe(true)
    expect(narrowed.customized).toBe(true)
    expect(narrowed.models.filter(model => model.enabled).map(model => model.id)).toEqual(['gpt-6-sol', 'gpt-6.1-sol'])
    expect(narrowed.models.length).toBe(initial.models.length)
    expect(f.mutations[0]).toEqual({
      ns: 'llm-pi-ai',
      ops: [{ op: 'set', path: ['providers', 'openai-codex', 'models'], value: [{ id: 'gpt-6-sol' }, { id: 'gpt-6.1-sol' }] }],
      expectedRevision: 1,
    })
    expect(updatedProviders).toEqual(['openai-codex'])

    const restored = await f.auth.account('set-models', { modelIds: ids }) as {
      customized: boolean
      models: Array<{ id: string; enabled: boolean }>
    }
    expect(restored.customized).toBe(false)
    expect(restored.models.every(model => model.enabled)).toBe(true)
    expect(f.mutations[1]).toEqual({
      ns: 'llm-pi-ai',
      ops: [{ op: 'unset', path: ['providers', 'openai-codex', 'models'] }],
      expectedRevision: 2,
    })
    expect(updatedProviders).toEqual(['openai-codex', 'openai-codex'])
  })

  it('preserves existing per-model settings and folds modelOverrides when narrowing models', async () => {
    const f = await fixture({
      initialProfile: {
        apiKeyEnv: 'DSH_OPENAI_CODEX_TOKEN',
        transport: 'sse',
        modelOverrides: { 'gpt-6.1-sol': { contextWindow: 128000 } },
      },
    })

    await f.auth.account('set-models', { modelIds: ['gpt-6.1-sol'] })
    expect(f.mutations[0]?.ops).toEqual([
      { op: 'set', path: ['providers', 'openai-codex', 'models'], value: [{ id: 'gpt-6.1-sol', contextWindow: 128000 }] },
      { op: 'unset', path: ['providers', 'openai-codex', 'modelOverrides'] },
    ])
  })

  it('rejects empty selection, unknown models, and read-only profiles', async () => {
    const f = await fixture()
    await expect(f.auth.account('set-models', { modelIds: [] })).rejects.toThrow('Select at least one Codex model.')
    await expect(f.auth.account('set-models', { modelIds: ['nonexistent-model'] })).rejects.toThrow('Unknown Codex model "nonexistent-model".')

    const readOnly = await fixture({ writable: false })
    const state = await readOnly.auth.account('models', {}) as { writable: boolean }
    expect(state.writable).toBe(false)
    await expect(readOnly.auth.account('set-models', { modelIds: ['gpt-6.1-sol'] })).rejects.toThrow('read-only')
  })
})
