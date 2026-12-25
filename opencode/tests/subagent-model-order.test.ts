import { beforeEach, describe, expect, test } from "bun:test"
import SubagentModelOrder, {
  SUBAGENT_MODEL_PREFERENCES,
  clearRateLimitRegistry,
  formatModelPreference,
  isModelRateLimited,
  isUsableModel,
  markModelRateLimited,
  selectSubagentModel,
  type ModelPreference,
  type ModelRef,
} from "../plugins/subagent-model-order"

type CatalogModel = NonNullable<Parameters<typeof isUsableModel>[0]>
type BeforeHook = (event: {
  sessionID?: string
  tool: string
  input: { sessionID?: string; model?: string;[key: string]: unknown }
}) => Promise<void> | void

function catalogModel(preference: ModelPreference, overrides: Partial<CatalogModel> = {}): CatalogModel {
  return {
    providerID: preference.providerID,
    id: preference.id,
    modelID: preference.id,
    type: "chat",
    enabled: true,
    status: "active",
    capabilities: { tools: true },
    variants: preference.variant ? [{ id: preference.variant }] : [],
    ...overrides,
  }
}

function modelRef(preference: ModelPreference): ModelRef {
  return {
    providerID: preference.providerID,
    id: preference.id,
    ...(preference.variant ? { variant: preference.variant } : {}),
  }
}

type RetryHookEvent = {
  model: { providerID: string; id: string }
  error: { type?: string; message?: string; status?: number; retryAfterMs?: number }
  decision?: { retry?: boolean; delay?: unknown }
}

type RetryHookHandler = (event: RetryHookEvent) => void | Promise<void>

async function setupHook(initialModels: CatalogModel[]) {
  let models = initialModels
  let listCalls = 0
  let hook: BeforeHook | undefined
  let retryHandler: RetryHookHandler | undefined

  await SubagentModelOrder.setup({
    model: {
      list: async () => {
        listCalls += 1
        return { data: models }
      },
    },
    tool: {
      hook: async (name, callback) => {
        expect(name).toBe("execute.before")
        hook = callback
      },
    },
    session: {
      get: async ({ sessionID }) => sessionID === "nested"
        ? { parentID: "root" }
        : { model: { providerID: "openai", id: "main", variant: "high" } },
      hook: async (name, callback) => {
        expect(name).toBe("retry")
        retryHandler = callback as RetryHookHandler
        return { dispose: () => undefined }
      },
    },
  })

  return {
    run: (event: Parameters<BeforeHook>[0]) => hook!(event),
    setModels: (next: CatalogModel[]) => {
      models = next
    },
    listCalls: () => listCalls,
    emitRetry: async (event: RetryHookEvent) => {
      await retryHandler?.(event)
    },
  }
}

describe("subagent model selection", () => {
  beforeEach(clearRateLimitRegistry)

  test("selects the first usable preference and omits an unspecified variant", () => {
    const models = [...SUBAGENT_MODEL_PREFERENCES].reverse().map((preference) => catalogModel(preference))
    const snapshot = structuredClone(models)

    expect(selectSubagentModel(models)).toEqual(modelRef(SUBAGENT_MODEL_PREFERENCES[0]))
    expect(models).toEqual(snapshot)
  })

  test("falls through disabled preferences in order and preserves requested variants", () => {
    const models = SUBAGENT_MODEL_PREFERENCES.map((preference) => catalogModel(preference))

    for (let index = 0; index < SUBAGENT_MODEL_PREFERENCES.length - 1; index += 1) {
      models[index] = { ...models[index], enabled: false }
      expect(selectSubagentModel(models)).toEqual(modelRef(SUBAGENT_MODEL_PREFERENCES[index + 1]))
    }
  })

  test("rejects missing, disabled, deprecated, non-chat, and tool-incapable models", () => {
    const preference = SUBAGENT_MODEL_PREFERENCES[0]
    const unusable: (CatalogModel | undefined)[] = [
      undefined,
      catalogModel(preference, { providerID: "other" }),
      catalogModel(preference, { id: "other", modelID: preference.id }),
      catalogModel(preference, { enabled: false }),
      catalogModel(preference, { status: "deprecated" }),
      catalogModel(preference, { type: "image" }),
      catalogModel(preference, { capabilities: undefined }),
      catalogModel(preference, { capabilities: { tools: false } }),
    ]

    for (const model of unusable) expect(isUsableModel(model, preference)).toBe(false)
    expect(isUsableModel(catalogModel(preference, { type: undefined }), preference)).toBe(true)
  })

  test("requires the requested variant to exist", () => {
    const preference = SUBAGENT_MODEL_PREFERENCES.find((entry) => entry.variant)!

    expect(isUsableModel(catalogModel(preference, { variants: undefined }), preference)).toBe(false)
    expect(isUsableModel(catalogModel(preference, { variants: [] }), preference)).toBe(false)
    expect(isUsableModel(catalogModel(preference, { variants: [{ id: "different-variant" }] }), preference)).toBe(false)
    expect(isUsableModel(catalogModel(preference, { variants: [{ id: preference.variant! }] }), preference)).toBe(true)
  })

  test("returns no preference for an empty catalog", () => {
    expect(selectSubagentModel([])).toBeUndefined()
  })

  test("preserves an explicit model byte-for-byte without reading the catalog", async () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    const callerModel = "Caller/Provider-Model#Variant.Exact"
    const plugin = await setupHook([catalogModel(first)])
    const event = { tool: "subagent", input: { prompt: "Investigate", model: callerModel } }

    await plugin.run(event)

    expect(plugin.listCalls()).toBe(0)
    expect(event.input.model).toBe(callerModel)
  })

  test("fills a missing model with the first usable preference", async () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    const models = [...SUBAGENT_MODEL_PREFERENCES].reverse().map((preference) => catalogModel(preference))
    const plugin = await setupHook(models)
    const event: Parameters<BeforeHook>[0] = { tool: "subagent", input: { prompt: "Investigate" } }

    await plugin.run(event)

    expect(plugin.listCalls()).toBe(1)
    expect(event.input).toEqual({ prompt: "Investigate", model: formatModelPreference(first) })
  })

  test("refreshes the catalog on later missing-model launches and falls through unavailable preferences", async () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    const second = SUBAGENT_MODEL_PREFERENCES[1]
    const plugin = await setupHook([catalogModel(first)])
    const firstLaunch: Parameters<BeforeHook>[0] = { tool: "subagent", input: { prompt: "Investigate" } }

    await plugin.run(firstLaunch)
    expect(plugin.listCalls()).toBe(1)
    expect(firstLaunch.input).toEqual({ prompt: "Investigate", model: formatModelPreference(first) })

    plugin.setModels([catalogModel(second)])
    const secondLaunch: Parameters<BeforeHook>[0] = { tool: "subagent", input: { prompt: "Review" } }
    await plugin.run(secondLaunch)
    expect(plugin.listCalls()).toBe(2)
    expect(secondLaunch.input).toEqual({ prompt: "Review", model: formatModelPreference(second) })
  })

  test("leaves existing child sessions and other tools untouched", async () => {
    const plugin = await setupHook([catalogModel(SUBAGENT_MODEL_PREFERENCES[0])])
    const existing = { tool: "subagent", input: { sessionID: "ses_existing", prompt: "Resume" } }
    const otherTool = { tool: "read", input: { filePath: "README.md" } }
    const snapshot = structuredClone([existing, otherTool])

    await plugin.run(existing)
    await plugin.run(otherTool)

    expect(plugin.listCalls()).toBe(0)
    expect([existing, otherTool]).toEqual(snapshot)
  })

  test("inherits the root model and effort on a nested launch with no usable preference", async () => {
    const plugin = await setupHook([])
    const event: Parameters<BeforeHook>[0] = { sessionID: "nested", tool: "subagent", input: { prompt: "Investigate" } }

    await plugin.run(event)
    expect(plugin.listCalls()).toBe(1)
    expect(event.input).toEqual({ prompt: "Investigate", model: "openai/main#high" })
  })

  test("passes an explicit model through with an empty catalog", async () => {
    const plugin = await setupHook([])
    const callerModel = "caller/model#custom"
    const event = { tool: "subagent", input: { prompt: "Investigate", model: callerModel } }

    await plugin.run(event)

    expect(plugin.listCalls()).toBe(0)
    expect(event.input.model).toBe(callerModel)
  })

  test("marks and expires rate-limit entries for a model", () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]

    markModelRateLimited(first.providerID, first.id, 1_000, 1_000)
    expect(isModelRateLimited(first.providerID, first.id, 1_500)).toBe(true)
    expect(isModelRateLimited(first.providerID, first.id, 2_000)).toBe(false)
  })

  test("skips a rate-limited preference when selecting a model", () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    const models = [...SUBAGENT_MODEL_PREFERENCES].reverse().map((preference) => catalogModel(preference))

    markModelRateLimited(first.providerID, first.id)

    expect(selectSubagentModel(models)).toEqual(modelRef(SUBAGENT_MODEL_PREFERENCES[1]))
  })

  test("marks the retry hook's model on status 429 even without rate-limit text", async () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    const second = SUBAGENT_MODEL_PREFERENCES[1]
    const plugin = await setupHook([catalogModel(first), catalogModel(second)])

    await plugin.emitRetry({
      model: { providerID: first.providerID, id: first.id },
      error: { type: "provider.server_error", status: 429 },
    })

    expect(isModelRateLimited(first.providerID, first.id)).toBe(true)

    const launch: Parameters<BeforeHook>[0] = { tool: "subagent", input: { prompt: "Investigate" } }
    await plugin.run(launch)
    expect(launch.input.model).toBe(formatModelPreference(second))
  })

  test("marks rate limits classified by message text alone", async () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    const plugin = await setupHook([catalogModel(first)])

    await plugin.emitRetry({
      model: { providerID: first.providerID, id: first.id },
      error: { type: "provider.error", message: "rate limit reached, retry later" },
    })

    expect(isModelRateLimited(first.providerID, first.id)).toBe(true)
  })

  test("passes the retry decision delay into the cooldown when available", async () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    const plugin = await setupHook([catalogModel(first)])

    await plugin.emitRetry({
      model: { providerID: first.providerID, id: first.id },
      error: { type: "provider.rate-limit", status: 429 },
      decision: { retry: true, delay: 120_000 },
    })

    expect(isModelRateLimited(first.providerID, first.id, Date.now() + 61_000)).toBe(true)
  })

  test("uses provider retryAfterMs to extend the cooldown", async () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    const plugin = await setupHook([catalogModel(first)])

    await plugin.emitRetry({
      model: { providerID: first.providerID, id: first.id },
      error: {
        type: "provider.go-active",
        message: "OpenCode Go is active.",
        status: 429,
        retryAfterMs: 3_600_000,
      },
      decision: { retry: false },
    })

    expect(isModelRateLimited(first.providerID, first.id, Date.now() + 61_000)).toBe(true)
  })

  test("a zero delay creates no active cooldown", () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    markModelRateLimited(first.providerID, first.id, 0)
    expect(isModelRateLimited(first.providerID, first.id)).toBe(false)
  })

  test("a later retry hook cannot shorten an existing fallback cooldown", () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    markModelRateLimited(first.providerID, first.id, 60_000, 1_000)
    markModelRateLimited(first.providerID, first.id, 0, 1_001)
    expect(isModelRateLimited(first.providerID, first.id, 60_000)).toBe(true)
    expect(isModelRateLimited(first.providerID, first.id, 61_000)).toBe(false)
  })

  test("ignores retries that are not rate-limit errors", async () => {
    const first = SUBAGENT_MODEL_PREFERENCES[0]
    const plugin = await setupHook([catalogModel(first)])

    await plugin.emitRetry({
      model: { providerID: first.providerID, id: first.id },
      error: { type: "provider.invalid-request", message: "Bad request" },
    })

    expect(isModelRateLimited(first.providerID, first.id)).toBe(false)
  })
})
