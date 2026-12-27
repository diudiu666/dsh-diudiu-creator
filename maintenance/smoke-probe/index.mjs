// Private boot-time probe for the candidate dsh-diudiu-creator bundle.
//
// Loaded only into a disposable DSH profile by smoke.mjs. It mounts the real
// `cordis` preset onto one agent and inspects the composition without sending
// any model request:
//   - the preset is registered and every row activated (agentPresets diagnostic)
//   - the preset is the default and is the one composed onto the agent
//   - key tools (file, shell, skill, subagent) are visible to the agent
//   - user skills from the disposable DSH_HOME are discovered and loadable

import fs from 'node:fs'

export const name = 'creator-smoke-probe'
export const inject = ['agentPresets', 'agents', 'agentDefaultModel', 'skills', 'tools']

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function apply(ctx) {
  const cwd = process.env.CREATOR_SMOKE_CWD || process.cwd()
  const outFile = process.env.CREATOR_SMOKE_OUT || ''
  const expectedSkills = String(process.env.CREATOR_SMOKE_EXPECT_SKILLS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  const results = []
  const details = {}
  const add = (id, ok, detail = '') => {
    results.push({ id, ok: Boolean(ok), detail: String(detail ?? '') })
  }

  const finish = async (handle) => {
    const ok = results.length > 0 && results.every((row) => row.ok)
    const report = {
      kind: 'creator-smoke-probe',
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      node: process.version,
      cwd,
      expectedSkills,
      ok,
      results,
      details,
    }
    try {
      if (outFile) fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8')
    } catch (error) {
      console.error(`[creator-smoke] could not write report: ${error?.message || error}`)
    }
    console.error(`[creator-smoke] ${ok ? 'PASS' : 'FAIL'}`)
    for (const row of results) {
      console.error(`[creator-smoke] ${row.ok ? 'ok  ' : 'FAIL'} ${row.id}${row.detail ? ` — ${row.detail}` : ''}`)
    }
    try {
      await handle?.dispose?.()
    } catch {}
    const exit = ctx.get('appExit')
    const code = ok ? 0 : 2
    if (typeof exit === 'function') exit(code)
    else process.exit(code)
  }

  ;(async () => {
    let handle
    try {
      await ctx.get('loader')?.await?.()
      const presets = ctx.get('agentPresets')
      if (!presets) throw new Error('agentPresets service is not available')

      // The candidate preset is registered from the bundle patch during boot;
      // poll briefly so a slower activation cannot produce a false failure.
      let list = []
      for (let attempt = 0; attempt < 80; attempt++) {
        list = await presets.list()
        if (list.some((preset) => preset.id === 'cordis')) break
        await sleep(100)
      }
      details.presets = list.map((preset) => ({
        id: preset.id,
        name: preset.name || '',
        broken: preset.broken || '',
      }))
      const cordis = list.find((preset) => preset.id === 'cordis')
      add('preset.cordis.exists', Boolean(cordis), cordis ? 'found' : `missing; available: ${list.map((preset) => preset.id).join(', ')}`)
      if (cordis) {
        add('preset.cordis.displayName', cordis.name === '创造模式', `name=${JSON.stringify(cordis.name || '')}`)
        add('preset.cordis.active', !cordis.broken, cordis.broken || 'all preset rows activated')
      }
      const otherBroken = list.filter((preset) => preset.id !== 'cordis' && preset.broken)
      if (otherBroken.length) {
        details.otherBrokenPresets = otherBroken.map((preset) => ({ id: preset.id, broken: preset.broken }))
      }
      let defaultId = ''
      try {
        defaultId = presets.defaultId
      } catch (error) {
        details.defaultPresetError = String(error?.message || error)
      }
      add('preset.defaultIsCordis', defaultId === 'cordis', `default=${defaultId || '(none)'}`)
      if (!cordis || cordis.broken) {
        await finish(handle)
        return
      }

      const model = ctx.get('agentDefaultModel')
      const selection = model?.currentSelection?.()
      if (!selection?.provider || !selection?.model) {
        throw new Error('agentDefaultModel.currentSelection() returned no provider/model')
      }
      try {
        handle = await ctx.agents.create({
          sessionId: `session-creator-smoke-${process.pid}-${Date.now()}`,
          meta: { cwd, agentPreset: 'cordis' },
          agentOptions: selection,
          setup: async (agentCtx) => {
            await presets.mount(agentCtx, 'cordis')
          },
        })
      } catch (error) {
        add('agent.create', false, String(error?.stack || error))
        await finish(handle)
        return
      }
      const agent = handle.agent
      add('agent.create', true, `selection=${selection.provider}/${selection.model}`)
      const composed = presets.composedPreset(agent.ctx)
      add('agent.composedPreset', composed === 'cordis', `composed=${composed}`)

      // DSH's tool and skill services take the Agent object (the viewing scope).
      const toolNames = ctx
        .get('tools')
        .getAll(agent)
        .map((tool) => tool.name)
        .sort()
      details.tools = toolNames
      const requiredTools = [
        'read',
        'write',
        'edit',
        'skill',
        'subagent',
        'subagent_fork',
        'list_agents',
        process.platform === 'win32' ? 'pwsh' : 'bash',
      ]
      const missingTools = requiredTools.filter((tool) => !toolNames.includes(tool))
      add(
        'tools.required',
        missingTools.length === 0,
        missingTools.length ? `missing: ${missingTools.join(', ')}` : `${toolNames.length} tools visible`,
      )

      const skillsSvc = ctx.get('skills')
      const summaries = await skillsSvc.list({ scope: agent, cwd })
      const skillNames = summaries.map((skill) => skill.name).sort()
      details.skills = skillNames
      const missingSkills = expectedSkills.filter((skill) => !skillNames.includes(skill))
      add(
        'skills.discovered',
        missingSkills.length === 0,
        missingSkills.length ? `missing: ${missingSkills.join(', ')}` : `${skillNames.length} skills visible`,
      )
      for (const skill of expectedSkills) {
        if (!skillNames.includes(skill)) continue
        let ok = false
        let detail = ''
        try {
          const definition = await skillsSvc.get(skill, { scope: agent, cwd })
          ok = Boolean(definition)
          detail = ok ? 'loaded body' : 'not found'
        } catch (error) {
          detail = String(error?.message || error)
        }
        add(`skills.load:${skill}`, ok, detail)
      }

      await finish(handle)
    } catch (error) {
      add('probe.error', false, String(error?.stack || error))
      await finish(handle)
    }
  })()
}
