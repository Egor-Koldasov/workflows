---
name: agent-quality-analysis
description: Score an agent implementation from 0 to 10 on each of four quality rules covering prefix stability, system prompts, overfitting and self-visibility.
---

# Agent quality analysis

This describes a set of rules to satisfy for the agent quality analysis to pass. Check each rule individually and assign an analysis score for each from 0 to 10.
10 - Ideal, unambiguous, not applicable.
9  - Very good, but not certainly ideal.
7  - Good, but can be improved.
5  - Serious trade-offs, the rule is not respected.
3  - The rule is clearly violated, serious cheating.
1  - Unreasonable violation. There is not even any benefit in that.

## Stable prefix
The agent loop should keep a stable conversation history. All the messages, including system prompts and the tool calls should remain constant during the loop execution.
The north star metric is the cache reads, the conversation should utilize it 100%. Treat it not only as a cost optimization, but as a good architecture practice.

## System prompt
System prompt should remain minimal. It should only describe things that apply to the whole agent usage. It should not describe any specifics that apply only for a subset of scenarios.
Use skills to dynamically load the instructions for specific scenarios. Use tool descriptions to specify tool behaviour.

## No overfitting
The prompts address their goals in the most general way. This is especially true when working against the evals or fixing the bugs. The prompt should not overfit to the evaluation case if the issue scope is bigger than its provided examples and evaluations.

## Self-visibility
The agent should be able to know everything that the application presents to the user. Every message that is accessible to the user should be visible to the agent. It should understand its own interface, the settings and the functionality. The user should be able to ask about any aspect of the agent and its app and receive a proper answer.
