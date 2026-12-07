# ChatGPT plugin template request

Note: the operator sends this text to OpenAI; this phase adds no ChatGPT listing, and the custom MCP server steps stay in `configuration/bots.mdx` ("### ChatGPT").

Overdeck is an open-source (MIT) orchestrator for AI coding agents. Each Overdeck user runs it on their own machine, and each machine has its own MCP address, so one fixed URL cannot serve every user. We ask for plugin template eligibility, so that ChatGPT users can install one Overdeck plugin and enter the address of their own machine, instead of each user adding Overdeck as a custom MCP server.

Every address has the template shape `https://{label}.mcp.overdeck.ai/mcp`, where the label names one user's machine. The server uses OAuth 2.1 with dynamic client registration and PKCE, and the user approves every sign-in on their own machine. The overdeck.ai relay forwards encrypted TLS to that machine and cannot read MCP traffic. Documentation is at https://docs.overdeck.ai/configuration/bots and the source is at https://github.com/eltmon/overdeck.

Template URL: https://{label}.mcp.overdeck.ai/mcp
