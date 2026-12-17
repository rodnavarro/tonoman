# tonoman (the command)

Drive your Tonoman from your coding agent (Claude Code, Codex) or a terminal: your team's agents and
their skills, and your ContextBrains (your second brain). Every command is one call to your Tonoman's
connector, in your name. The first command opens your browser to sign in, the way you sign in to
Tonoman, and you click Allow.

```
npm install -g https://github.com/rodnavarro/tonoman/releases/latest/download/tonoman-cli.tgz
tonoman get contextbrains
tonoman help
```

The grammar is kubectl's: a verb, a resource, a name, then flags (`tonoman get agents`,
`tonoman add skill receipts -a Lucario`, `tonoman apply page notes.md -c "Ana's SecondBrain"`).

Build the file a release carries: `cd cli && npm install && npm pack` → rename to `tonoman-cli.tgz`.
