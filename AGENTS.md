# Workflows

This is a personal lab for learning how to build AI agents, integrate them into applications, and experiment with different designs. Favor small, understandable changes that leave room for the owner to write code and try alternatives.

- Each user has one personal assistant and a single ongoing main thread. Clients open it automatically. Users do not create or switch chats. The owner plans to design sub-agent threads separately.
- The owner controls `manual/`, including the LLM loop, adapters, tools, and CLI. Read it for context. Only add, edit, move, delete, or reformat files there when the owner explicitly requests that specific manual library change. A request for a feature elsewhere does not grant permission to change manual.
- Keep experiments outside `manual/` and use the existing interfaces. Respect any additional areas the owner reserves.
- Use TypeScript. Run `npm run typecheck` and relevant tests. Keep secrets in the ignored root `.env`.
- Unless the owner says otherwise, commit completed changes and push them to the current branch’s configured upstream. Verify that the remote branch points to the pushed commit. Leave unrelated staged and unstaged work untouched.
