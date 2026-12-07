import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { ClaudeCode } from "@/claude/claude"

// Sign-in for the Claude Code agent. Distil never handles Anthropic credentials itself: the subscription and Console
// logins run the official `claude auth login`, which stores them where Claude Code (and so the Agent SDK) reads them.
// API keys belong to the separate Anthropic provider; Claude Code is OAuth only.
export async function ClaudeCodeAuthPlugin(_input: PluginInput): Promise<Hooks> {
  // Marker only: Claude Code holds the real credentials.
  const connected = {
    type: "success" as const,
    provider: ClaudeCode.PROVIDER_ID,
    refresh: "",
    access: "claude-code-cli",
    expires: 0,
  }
  const login = (method: "claudeai" | "console", label: string) => ({
    type: "oauth" as const,
    label,
    async authorize(inputs?: Record<string, string>) {
      // Already signed in to Claude Code (with either method): reuse that login instead of signing in again. A re-auth
      // (the TUI saw the login expire) always signs in fresh, since status() can still report an expired login.
      const existing = inputs?.reauth ? { loggedIn: false, email: undefined } : await ClaudeCode.status()
      if (existing.loggedIn)
        return {
          url: "",
          instructions: `Already signed in to Claude Code${existing.email ? ` as ${existing.email}` : ""}. Using that login.`,
          method: "auto" as const,
          async callback() {
            return connected
          },
        }
      const run = ClaudeCode.login(method)
      // The browser normally opens by itself; the printed link is the fallback.
      const url = await Promise.race([run.url, Bun.sleep(5_000).then(() => undefined)])
      return {
        url: url ?? "https://claude.ai/login",
        instructions:
          "Running Claude Code's own sign-in (claude auth login). Finish it in the browser window it opened. Claude Code keeps the login; DistilCode never sees your credentials.",
        method: "auto" as const,
        async callback() {
          const code = await run.exited
          const status = await ClaudeCode.status()
          if (code !== 0 || !status.loggedIn) return { type: "failed" as const }
          return connected
        },
      }
    },
  })

  return {
    auth: {
      provider: ClaudeCode.PROVIDER_ID,
      // The stored marker is what marks Claude Code connected; the SDK reads the real login from Claude Code itself.
      async loader() {
        return {}
      },
      methods: [
        login("claudeai", "Claude subscription (Pro/Max)"),
        login("console", "Anthropic Console account"),
      ],
    },
  }
}
