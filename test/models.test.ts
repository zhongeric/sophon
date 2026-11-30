import assert from 'node:assert/strict'
import { test } from 'node:test'
import { models } from 'nanocode-ts/models'
import { defaultAllowedModels, defaultModels, type LoopModels } from '../src/core/workflows/code-review-loop.ts'
import { defaultDevelopModels } from '../src/core/workflows/develop.ts'
import { defaultResearchModels } from '../src/core/workflows/research.ts'

const loopChoices = (choices: LoopModels) => [...Object.values(choices.step1), ...Object.values(choices.step2), choices.light]

test('each default model is on the allowed list, and the pinned nanocode-ts lists it for its harness', () => {
  const { generators, review, ...research } = defaultResearchModels
  const choices = [...loopChoices(defaultModels), ...Object.values(defaultDevelopModels), ...Object.values(research), ...generators, ...loopChoices(review)]
  for (const choice of choices) {
    assert.ok(defaultAllowedModels.includes(choice.model), `${choice.model} is not on the allowed list`)
    const harness = models.harnesses.find((entry) => entry.id === choice.provider)
    assert.ok(harness?.models.some((entry) => entry.id === choice.model), `nanocode-ts lists no ${choice.provider} model ${choice.model}`)
  }
})
