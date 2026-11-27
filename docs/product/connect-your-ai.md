# Connect ChatGPT or Claude to Tonoman

Connect the AI you already use to your Tonoman. Then you ask it, in your own words, to save things in
your SecondBrain, find them again, and set up your agents.

**Time:** about 5 minutes. **You need:** a ChatGPT or Claude plan, and a computer (Windows or Mac).

## Regular chat or a coding agent?

ChatGPT and Claude each come in two kinds:

- **Regular chat** (chatgpt.com, claude.ai, or the chat in the app) answers you. It cannot run
  programs on your computer, so it cannot connect itself to Tonoman.
- **A coding agent** (Codex in the ChatGPT app, Claude Code in the Claude app) can also run programs
  on your computer. It installs the `tonoman` command and uses it for you.

To connect to Tonoman, use the coding agent. It comes with your plan.

## 1. Open the coding agent

**ChatGPT:** install the ChatGPT desktop app from https://chatgpt.com/download and sign in. At the
top left, switch from **ChatGPT** to **Codex**.

![The ChatGPT desktop app: pick Codex at the top left](images/chatgpt-desktop-codex.png)

**Claude:** install the Claude desktop app from https://claude.ai/download and sign in. At the top,
click the **Code** button (`</>`) to start a Claude Code session.

![The Claude desktop app: the Code button at the top](images/claude-desktop-claude-code.png)

Start a new conversation.

## 2. Paste the line from Tonoman

In Tonoman, open **Setup** (step 1) or click **Connect your agent** at the top right. Tonoman copies
one line. Paste it into the conversation and send it.

Your agent reads Tonoman's steps and installs the `tonoman` command. It may ask you to allow it to run
a command: allow it.

## 3. Sign in and click Allow

Your browser opens on Tonoman. You are usually signed in already. Pick your team and click
**Allow**. Then tell your agent "go on".

## 4. Try it

Ask your agent:

> Can you see my SecondBrain in Tonoman? Save a page there about
> https://en.wikipedia.org/wiki/Pillars_of_Creation, with its picture.

Your agent reads the page, writes a short summary with the picture, and saves it in your SecondBrain.
Open **ContextBrain** in Tonoman to see it.

Then try:

- "Which agents do I have in Tonoman?"
- "What did I save about the Pillars of Creation?"

## If something goes wrong

- **"I can't run commands" or "I can't connect to that":** you are in regular chat. Switch to Codex
  or Claude Code (step 1) and paste the line again.
- **"node: command not found":** your agent needs Node.js. Install the LTS version from
  https://nodejs.org, then ask your agent to go on.
- **The sign-in page did not open:** your agent shows a link. Open it in your browser.
