import { describe, expect, it } from "vitest"

import {
  ANTIGRAVITY_BEHAVIOR,
  CLAUDE_CODE_BEHAVIOR,
  GROK_BEHAVIOR,
  PRIME_AGENT_BEHAVIOR,
  getHarnessBehavior,
  getRuntimeBehavior,
  normalizeHarnessName,
  type RuntimeName,
} from "./harness-behavior"
import { ANTIGRAVITY_CAPABILITIES, GROK_CAPABILITIES, HARNESS_CAPABILITY_KEYS } from "./harness-capabilities"
import { KNOWN_HARNESSES } from "./types"

describe("PRIME_AGENT_BEHAVIOR", () => {
  it("getHarnessBehavior('prime-agent') returns PRIME_AGENT_BEHAVIOR, never the Claude fallback", () => {
    expect(getHarnessBehavior("prime-agent")).toBe(PRIME_AGENT_BEHAVIOR)
    expect(getHarnessBehavior("prime-agent")).not.toBe(CLAUDE_CODE_BEHAVIOR)
    expect(getRuntimeBehavior("prime-agent")).toBe(PRIME_AGENT_BEHAVIOR)
  })

  it("carries the Prime-specific kinds", () => {
    expect(PRIME_AGENT_BEHAVIOR.displayName).toBe("Prime Agent")
    expect(PRIME_AGENT_BEHAVIOR.launchCommandKind).toBe("prime-agent-host")
    expect(PRIME_AGENT_BEHAVIOR.deliveryKind).toBe("prime-agent-host-rpc")
    expect(PRIME_AGENT_BEHAVIOR.readinessKind).toBe("prime-agent-host-ready")
    expect(PRIME_AGENT_BEHAVIOR.transcriptKind).toBe("prime-agent-jsonl")
    expect(PRIME_AGENT_BEHAVIOR.sessionIdSource).toBe("prime-agent-session-id")
    expect(PRIME_AGENT_BEHAVIOR.contextLayerKind).toBe("prime-agent")
    expect(PRIME_AGENT_BEHAVIOR.feedKind).toBe("prime_agent")
    expect(PRIME_AGENT_BEHAVIOR.workAgentMode).toBe("prime-agent-host")
    expect(PRIME_AGENT_BEHAVIOR.supportsPtySupervisor).toBe(false)
  })

  it("no-loss: KNOWN_HARNESSES contains prime-agent and every harness has a dedicated behavior", () => {
    expect(KNOWN_HARNESSES.has("prime-agent")).toBe(true)
    const seen = new Set<string>()
    for (const harness of KNOWN_HARNESSES) {
      const behavior = getHarnessBehavior(harness as Parameters<typeof getHarnessBehavior>[0])
      if (harness !== "claude-code") expect(behavior).not.toBe(CLAUDE_CODE_BEHAVIOR)
      seen.add(behavior.displayName)
    }
    expect(seen.has("Prime Agent")).toBe(true)
  })
})

describe("GROK_BEHAVIOR (PAN-5078)", () => {
  it("getHarnessBehavior('grok') returns the Grok Build behavior with four effort levels", () => {
    expect(getHarnessBehavior("grok")).toBe(GROK_BEHAVIOR)
    expect(getHarnessBehavior("grok").displayName).toBe("Grok Build")
    expect(getHarnessBehavior("grok").effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"])
    expect(getHarnessBehavior("grok").contextLayerKind).toBe("grok")
    expect(getHarnessBehavior("grok").processNames).toEqual(["acp-host", "grok", "grok-native"])
  })

  it("is a known harness name", () => {
    expect(KNOWN_HARNESSES.has("grok")).toBe(true)
    expect(normalizeHarnessName("grok")).toBe("grok")
  })

  it("declares Grok Build capabilities with the overdeck MCP server", () => {
    const capabilities = getHarnessBehavior("grok").capabilities
    expect(capabilities).toBe(GROK_CAPABILITIES)
    expect(capabilities.npmPackage).toBe("@xai-official/grok")
    expect(capabilities.updateArgs).toEqual(["update"])
    expect(capabilities.overdeckMcp).toBe(true)
    expect(capabilities.binaryLabel).toBe("Grok Build")
  })
})

describe("ANTIGRAVITY_BEHAVIOR (PAN-5587)", () => {
  it("getHarnessBehavior('antigravity') returns the Antigravity ACP-host behavior with four effort levels", () => {
    const behavior = getHarnessBehavior("antigravity")
    expect(behavior).toBe(ANTIGRAVITY_BEHAVIOR)
    expect(behavior.displayName).toBe("Antigravity")
    expect(behavior.executableName).toBe("agy")
    expect(behavior.launchCommandKind).toBe("acp-host")
    expect(behavior.effortLevels).toEqual(["low", "medium", "high", "xhigh"])
    expect(behavior.contextLayerKind).toBe("antigravity")
    expect(behavior.processNames).toEqual(["acp-host", "agy"])
  })

  it("is a known harness name", () => {
    expect(KNOWN_HARNESSES.has("antigravity")).toBe(true)
    expect(normalizeHarnessName("antigravity")).toBe("antigravity")
  })

  it("declares Antigravity capabilities with the overdeck MCP server and no npm package", () => {
    const capabilities = getHarnessBehavior("antigravity").capabilities
    expect(capabilities).toBe(ANTIGRAVITY_CAPABILITIES)
    expect(capabilities.overdeckMcp).toBe(true)
    expect(capabilities.npmPackage).toBeNull()
    expect(capabilities.updateArgs).toEqual(["update"])
    expect(capabilities.binaryLabel).toBe("Antigravity CLI")
    expect(capabilities.installHint).toBe("curl -fsSL https://antigravity.google/cli/install.sh | bash")
  })
})

describe("steerKind (PAN-4292)", () => {
  it("Claude Code steers with its send-now keys", () => {
    expect(getHarnessBehavior("claude-code").steerKind).toBe("send-now-keys")
  })

  it("Pi (ohmypi and pi) steers over the control channel", () => {
    expect(getHarnessBehavior("ohmypi").steerKind).toBe("control-channel")
    expect(getHarnessBehavior("pi").steerKind).toBe("control-channel")
  })

  it("every other harness has no steer delivery", () => {
    for (const harness of ["codex", "acp", "opencode", "kimi-code", "muse", "prime-agent", "grok"] as const) {
      expect(getHarnessBehavior(harness).steerKind).toBeNull()
    }
  })
})

describe("HarnessCapabilities (PAN-4562)", () => {
  const RUNTIMES: readonly RuntimeName[] = ["claude-code", "ohmypi", "codex", "acp", "kimi-code", "opencode", "muse", "prime-agent", "grok"]

  it("every runtime declares every capability key with a defined value", () => {
    for (const runtime of RUNTIMES) {
      const capabilities = getRuntimeBehavior(runtime).capabilities
      expect(Object.keys(capabilities).sort()).toEqual([...HARNESS_CAPABILITY_KEYS].sort())
      for (const key of HARNESS_CAPABILITY_KEYS) expect(capabilities[key]).not.toBeUndefined()
    }
  })

  it("OpenCode declares its own capabilities, not ACP's", () => {
    const opencode = getRuntimeBehavior("opencode").capabilities
    expect(opencode).not.toBe(getRuntimeBehavior("acp").capabilities)
    expect(opencode.hostEffortFlag).toBe(true)
    expect(opencode.binaryConfigKey).toBeNull()
    expect(opencode.contextChannel).toBe("acp-initial-context")
  })

  it.each([
    ["claude-code", "transcript-copy"],
    ["pi", "transcript-copy"],
    ["codex", "none"],
    ["acp", "fresh-replay"],
    ["opencode", "fresh-replay"],
    ["grok", "fresh-replay"],
    ["antigravity", "fresh-replay"],
    ["kimi-code", "none"],
    ["ohmypi", "none"],
    ["muse", "none"],
    ["prime-agent", "none"],
  ] as const)("%s declares conversationRewind=%s (PAN-5852 D-1)", (runtime, tier) => {
    expect(getHarnessBehavior(runtime).capabilities.conversationRewind).toBe(tier)
  })

  it("declares servedModelProviders for Codex only (PAN-4918 D-11)", () => {
    expect(getHarnessBehavior("codex").capabilities.servedModelProviders).toEqual(["openai"])
    expect(getHarnessBehavior("claude-code").capabilities.servedModelProviders).toBeNull()
    expect(getHarnessBehavior("pi").capabilities.servedModelProviders).toBeNull()
    expect(getHarnessBehavior("opencode").capabilities.servedModelProviders).toBeNull()
  })

  it("declares planAccountRoute for Codex and Claude Code only (PAN-6058)", () => {
    expect(getHarnessBehavior("codex").capabilities.planAccountRoute).toBe("codex-native")
    expect(getHarnessBehavior("claude-code").capabilities.planAccountRoute).toBe("by-model")
    expect(getHarnessBehavior(null).capabilities.planAccountRoute).toBe("by-model")
    expect(getHarnessBehavior("pi").capabilities.planAccountRoute).toBeNull()
    expect(getHarnessBehavior("grok").capabilities.planAccountRoute).toBeNull()
  })

  it.each([
    ["claude-code", "os-sandbox"],
    ["codex", "write-sandbox"],
    ["muse", "harness-default"],
    ["pi", "none"],
    ["ohmypi", "none"],
    ["acp", "none"],
    ["kimi-code", "none"],
    ["opencode", "none"],
    ["grok", "none"],
    ["antigravity", "none"],
    ["prime-agent", "none"],
  ] as const)("%s declares agentIsolation=%s (PAN-5754 D-14)", (runtime, tier) => {
    expect(getHarnessBehavior(runtime).capabilities.agentIsolation).toBe(tier)
  })

  it.each([
    ["claude-code", "per-request"],
    ["codex", "swept"],
    ["pi", "swept"],
    ["ohmypi", "swept"],
    ["acp", "not-live"],
    ["kimi-code", "not-live"],
    ["opencode", "not-live"],
    ["muse", "not-live"],
    ["prime-agent", "not-live"],
    ["grok", "not-live"],
    ["antigravity", "not-live"],
  ] as const)("%s declares tokenReporting=%s (PAN-7208)", (runtime, reporting) => {
    expect(getHarnessBehavior(runtime).capabilities.tokenReporting).toBe(reporting)
  })

  it("declares transcriptShowsRunningTurn exactly for the Codex and ACP transcripts (PAN-7712)", () => {
    const fromTranscript = new Set(["codex", "acp", "opencode", "grok", "antigravity"])
    for (const runtime of RUNTIMES) {
      expect(getHarnessBehavior(runtime).capabilities.transcriptShowsRunningTurn).toBe(fromTranscript.has(runtime))
    }
  })

  it("declares chromeHelper only for Claude Code (PAN-7838)", () => {
    for (const runtime of RUNTIMES) {
      expect(getHarnessBehavior(runtime).capabilities.chromeHelper).toBe(runtime === "claude-code")
    }
  })

  it("declares startupMenuStallSignal only for Claude Code (PAN-4242)", () => {
    for (const runtime of RUNTIMES) {
      expect(getHarnessBehavior(runtime).capabilities.startupMenuStallSignal).toBe(runtime === "claude-code")
    }
  })

  it("declares overdeckMcp exactly for the harnesses wired to the overdeck MCP server (PAN-4932, PAN-4933, PAN-4934)", () => {
    const injected = new Set(["claude-code", "codex", "acp", "opencode", "grok"])
    for (const runtime of RUNTIMES) {
      expect(getHarnessBehavior(runtime).capabilities.overdeckMcp).toBe(injected.has(runtime))
    }
  })

  it.each([
    ["claude-code", "append-system-prompt-file", false, false],
    ["ohmypi", "append-system-prompt", false, false],
    ["codex", "developer_instructions", false, false],
    ["acp", "acp-initial-context", true, true],
    ["kimi-code", "initial-message-envelope", true, true],
    ["opencode", "acp-initial-context", true, true],
    ["muse", "append-system-prompt-file", true, false],
    ["prime-agent", "prime-agent-append-system-prompt", true, true],
    ["grok", "acp-initial-context", true, true],
  ] as const)("%s declares contextChannel=%s stopRuntimeOnStartFailure=%s initialPromptMustLand=%s", (runtime, contextChannel, stopRuntimeOnStartFailure, initialPromptMustLand) => {
    const capabilities = getRuntimeBehavior(runtime).capabilities
    expect(capabilities.contextChannel).toBe(contextChannel)
    expect(capabilities.stopRuntimeOnStartFailure).toBe(stopRuntimeOnStartFailure)
    expect(capabilities.initialPromptMustLand).toBe(initialPromptMustLand)
  })
})

describe("normalizeHarnessName (PAN-4562)", () => {
  it("maps legacy pi to ohmypi, keeps known names, and rejects everything else", () => {
    // PAN-5212: pi is its own harness again; a stored pi reads as pi.
    expect(normalizeHarnessName("pi")).toBe("pi")
    expect(normalizeHarnessName("codex")).toBe("codex")
    expect(normalizeHarnessName("claude")).toBeNull()
    expect(normalizeHarnessName(42)).toBeNull()
    expect(normalizeHarnessName(undefined)).toBeNull()
  })

  it("gives pi and ohmypi distinct behaviors on the shared pi-family kinds (PAN-5212)", () => {
    expect(getHarnessBehavior("pi")).not.toBe(getHarnessBehavior("ohmypi"))
    expect(getHarnessBehavior("pi").executableName).toBe("pi")
    expect(getHarnessBehavior("pi").launchCommandKind).toBe(getHarnessBehavior("ohmypi").launchCommandKind)
  })

  it("getHarnessBehavior falls back to Claude Code for missing or unknown names", () => {
    expect(getHarnessBehavior(undefined)).toBe(CLAUDE_CODE_BEHAVIOR)
    expect(getHarnessBehavior("nope" as never)).toBe(CLAUDE_CODE_BEHAVIOR)
  })
})
