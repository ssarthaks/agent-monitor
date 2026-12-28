# Sharing the MCP proxy deep dive

Drafts for the post [Building a Local-First Security Runtime and MCP Proxy for AI Coding Agents](https://www.sarthaksharma.com.np/blogs/local-first-mcp-proxy-security-runtime-ai-coding-agents). Nothing here is posted automatically. The numbers are from v5.0.0 on an Apple M4, so check them again after a release.

## Show HN

Submit the repository, not the post: Show HN is for things people can try. Then add the text as the first comment.

**Title:** `Show HN: Agent Monitor – a local policy gate for MCP tool calls`

**URL:** `https://github.com/ssarthaks/agent-monitor`

> Agent Monitor is a local stdio proxy between an MCP client and its servers. It checks each tools/call and resources/read against a deterministic policy (allow, ask, deny) before forwarding it, and writes the decision to a hash-chained SQLite log. No model takes part in the decision.
>
> Some trade-offs you may want to argue with:
>
> - Matching is asymmetric. A deny rule matches any spelling of an action (unwrapped, dequoted, URL-decoded, symlink-resolved). An allow rule has to match the literal command and every path alias. In 4.2, `sudo npm test` inherited the permission for `npm test`.
> - It adds about 0.31 ms per allowed call at the median. Most of that is SQLite writes, not policy.
> - It is a gate, not a sandbox. The MCP server still runs as your user, so an untrusted one needs a container as well.
> - The default decision is allow. `find ~ -delete` gets through unless you add a rule or use the strict preset.
>
> The worst bug I found was in the approval prompt: the macOS notification interpolated the agent's command into AppleScript, so asking for approval could run code. It is fixed in 5.0.
>
> Design, bypasses and benchmarks: https://www.sarthaksharma.com.np/blogs/local-first-mcp-proxy-security-runtime-ai-coding-agents
>
> macOS is tested, Linux only in CI, Windows doesn't work yet. MIT licensed. I'd most like to hear about bypasses (privately, through SECURITY.md).

## LinkedIn

> The worst security bug I found in my own security tool was in the safety feature.
>
> Agent Monitor pauses risky AI agent actions and asks a person to approve them. To do that, it showed a desktop notification containing the agent's command. That text was pasted into a script, so a crafted command could run code the moment approval was requested, before anyone had read it.
>
> The fix was small: pass untrusted text as data, never as part of the code. The lesson was larger. Every place that displays untrusted input is part of the attack surface, including the screen that asks "are you sure?"
>
> I wrote up the design, the other bypasses I found and what the checks cost in latency:
> https://www.sarthaksharma.com.np/blogs/local-first-mcp-proxy-security-runtime-ai-coding-agents

## Reddit or a developer community

Use this only as a reply where someone is already asking how to restrict or log MCP tool calls. Answer their question first, and read the community's self-promotion rules.

> One thing that caught me out: prefix allow rules don't survive shell syntax. If you allow `npm run *`, then `npm run test && rm -rf ~` matches too. Split the command and evaluate each part, and only let allow rules match the literal text.
>
> Also, a proxy only sees the calls that go through it. It won't cover your editor's built-in terminal, and it doesn't sandbox the MCP server itself.
>
> I maintain an open-source proxy that does this, so I'm biased. The bypasses I hit are written up here: https://www.sarthaksharma.com.np/blogs/local-first-mcp-proxy-security-runtime-ai-coding-agents
