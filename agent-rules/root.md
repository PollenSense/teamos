<!-- teamos -->
## TeamOS

This project uses [TeamOS](teamos/README.md) for AI team orchestration. The team workspace is in [team/](team/). See [teamos/agent-rules/cycle.md](teamos/agent-rules/cycle.md) for member cycle rules. A new message thread to a human member must say what it wants: a decide (question cards or `expectsReply: true`; a standalone, context-rooted ask that waits for its answer, since nothing goes ahead on silence) or an fyi (`fyi: true`); replies need none. See [teamos/docs/messages.md](teamos/docs/messages.md#asks-messages-to-a-human).
