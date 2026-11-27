# Link your AI plan: ChatGPT or Claude

Your agent thinks with an AI plan that you already pay for. You link the plan once, in Slack. Tonoman
does not bill you for AI.

## Which plan to use

- **You have ChatGPT Plus, Pro or Business:** use ChatGPT. We recommend it. OpenAI lets you use these
  plans with other tools through Codex, and that is how your agent signs in.
- **You have Claude Pro or Max:** you can use Claude. Your agent signs in the same way as Claude Code.
  Anthropic's rules for a Claude plan in a shared team tool are less clear. Read Anthropic's terms
  before many people use the agent.
- **You have both:** start with ChatGPT. You can change at any time.
- **You have neither:** get ChatGPT Plus first, then link it.

## Link the plan

Send your agent one of these messages in Slack:

| Your plan | Send |
|---|---|
| ChatGPT | `!connect chatgpt` |
| Claude | `!connect claude` |

Then:

- **ChatGPT:** the agent sends you a sign-in link and a one-time code. Open the link, sign in to
  ChatGPT, and enter the code. The agent tells you when you are connected.
- **Claude:** the agent sends you a sign-in link. Open it, sign in to Claude, and approve. Copy the
  code that Claude shows you. In Slack, click **I have my code** and paste it.

Now send the agent a message. It answers with your plan.

## Change the plan

Send the command for the other plan. The agent changes to that plan and sends you its sign-in link.
It keeps your old sign-in, so you can change back later.

## Sign out

Send `!disconnect chatgpt` or `!disconnect claude`. The agent then answers only after you link a plan
again.

## If the agent says "I'm not signed in to an AI plan"

No plan is linked, or the sign-in expired. Send the `!connect` command for your plan again.
