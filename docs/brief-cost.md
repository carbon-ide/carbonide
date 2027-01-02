# What the first fill of briefs costs

Measured on 2027-01-02 (UTC) with `npm run brief-cost`. All numbers of each request are in [brief-cost.json](brief-cost.json).

**In short:** filling a project with 63 files and 152 briefs took Claude 5 requests, about 3 minutes and $2.24 at list prices. That is about $0.036 for each file. Most of it pays for context that is not code.

**Not measured yet:** a medium project, a complete fill with Codex, and Cursor. So nothing here shows how the cost of a file changes with the size of a project.

## Projects

| Project | Source | Commit | Code files | Files with a brief | Symbols | Features and capabilities | Briefs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| small | `fixtures/bike-depot` of this repository | `8e5f33158587` | 63 | 63 | 71 | 18 | 152 |

`bike-depot` is the sample app of Carbonide, not the app of a customer. Its files are short, so real projects can cost more for each file. The medium project is missing because the session that measured was not allowed to clone a repository.

## Complete first fills

The mean of the runs, with the range in parentheses.

| Project | Agent | Mode | Runs | Input | Cache writes | Cache reads | Output | Cost | Requests | Time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| small | Claude | Supervised | 2 | 3,862 | 140,047 (135,849 to 144,244) | 3,146,362 (2,984,438 to 3,308,285) | 24,379 (24,180 to 24,577) | $2.24 ($2.18 to $2.31) | 5 | 3.3 min (3.1 to 3.5) |

| Project | Agent | Cost per file | Cost per brief | Tokens per file |
| --- | --- | --- | --- | --- |
| small | Claude | $0.0356 ($0.0346 to $0.0366) | $0.0148 ($0.0144 to $0.0152) | 52,613 (49,980 to 55,247) |

- **Model.** Claude Code 2.1.358 with its default, `claude-opus-5-6`. It also used `claude-haiku-5-5` for small jobs of its own.
- **Prices.** The [list prices](https://platform.claude.com/docs/en/about-claude/pricing) of Claude Opus 5.6 on that day, for a million tokens: $4 input, $8 cache writes that last an hour, $0.20 cache reads, $20 output. The cost is the one that Claude reports, and these prices lead to the same sum.
- **Plan.** The runs used the plan that is signed in. There the fill counts toward the limits of the plan, and the dollars only show its size.
- **Setup.** The agent loads the skills, plugins and instructions of the user, as in the app. Another user starts with a smaller or larger context.
- **Denied commands.** In both runs the script refused one harmless command of the agent, which then read the files in another way. That made these runs a little more expensive.

## Runs that did not finish

| Agent | Mode | Started (UTC) | Requests | Input | Cache writes | Cache reads | Output | Cost | Why |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude | Supervised | 04:35 | 1 | 2,207 | 65,870 | 537,425 | 8,174 | $0.79 | A mistake in the script refused the draft in `/tmp`. Fixed |
| Codex | Supervised | 04:49 | 1 | 2,726 | not reported | 9,344 | 103 | not reported | The script refused a harmless command, which ends the turn in Codex. Fixed |
| Codex | Supervised | 04:50 | 1 | 9,915 | not reported | 65,538 | 1,293 | not reported | Codex works read-only in Supervised and did not ask to write |
| Codex | Accept edits | 04:54 | 4 | 32,004 | not reported | 617,925 | 7,555 | not reported | 129 briefs in 3 requests. The fourth ended without any |
| Codex | Accept edits | 04:57 | 4 | 31,501 | not reported | 460,621 | 5,911 | not reported | 81 briefs in 2 requests. The next ended without any, twice |

- **Codex** used its default, `gpt-6-luna`. It reports neither cache writes nor a cost, and its prices could not be looked up in this session, so there is no amount in dollars. It said that it still had to write the briefs, and ended its turn.
- **Cursor** is not signed in for its SDK on this computer. The script can read its tokens, but no run was made.
- All Claude runs together cost $5.28 of the $60 that were allowed.

## What uses the tokens

By price, cache writes are about 50% of a fill, cache reads 28% and output 22%. Each text is written to the cache once, and then read again with every later call of the chat.

| Part of the context | Counted once | Counted for each call that had it |
| --- | --- | --- |
| System prompt, tools and instructions at the start | 24% | 35% |
| Added later without a message, such as tools, reminders and hidden thinking | 43% | 35% |
| What the agent wrote | 12% | 9% |
| Code that it read | 8% | 8% |
| Output of the brief script | 8% | 7% |
| Requests of Carbonide | 3% | 2% |
| Text of the two skills | 2% | 3% |

The size of the context is exact. How it is split is an estimate by the length of the texts.

- **Most of it is not about the project.** The first two rows are about two thirds. Code is 8%, and the skills are 2%.
- **Each request starts at a price.** The last request had one brief and cost $0.21 and $0.22. It added about 10,000 tokens to the context, although its texts have only a small part of that. Claude starts again for each turn and seems to add its tools and reminders again.
- **A long chat gets more expensive.** All requests go to one chat, which grew to about 150,000 tokens in 5 requests. Each further request for 20 files read 160,000 to 270,000 tokens more than the one before.

## What could make it cheaper

Each of these needs a ticket of its own. None of them was measured.

1. **Start a new chat after some requests.** A first request cost $0.55 and $0.74, and a later one for 20 files $0.43 to $0.52. With the growth above, a new chat is probably cheaper after about 7 requests.
2. **Send more than 20 names when they are small.** The fifth request was there for one brief only. Features and capabilities could count less than files.
3. **Start the agent with less.** A fill needs no plugins, MCP servers or skills of the user. Leaving them out would make the two largest parts smaller.
4. **Offer a smaller model for a fill.** Claude Sonnet 5.6 has half the price of Opus 5.6 for every kind of token. Somebody has to compare the quality of the lines.
5. **Do not ask for a suggested next prompt after a fill.** Carbonide turns that on for every turn but the first, and it probably reads the whole context once more.

Two problems came up that are not about the cost and need tickets too: **Ask agent** can end without briefs when Codex is in Supervised, the default mode, and Codex can stop halfway in Accept edits.

## Estimate for 10,000 files

**This is an estimate from one small project, not a measurement.** No such fill was run.

| Way | Estimate with Claude Opus 5.6 |
| --- | --- |
| Cost per file of the small project, times 10,000 | $346 to $366 |
| 500 requests, each in a new chat ($0.55 to $0.74) | $275 to $370 |
| 500 requests in chats that go on until the context is full | about $500 or more |

So it is roughly $300 to $500, in at least 500 requests. At 40 to 70 seconds each that is 6 to 10 hours of work for the agent, and someone has to click **Ask agent** each time. Longer files cost more. The last two rows leave out features and capabilities.

## Should Carbonide show an estimate before a first fill?

**Yes.** Even the small project cost over $2, and a large one can use up a plan.

- Show the number of files, briefs and requests. Carbonide knows these exactly, without an agent.
- Show a rough range for the cost only for Claude, with the model and the date of its prices, and call it an estimate. Use a medium project to check the number first.
- For Codex and Cursor, show only the number of requests until a complete fill was measured.
- Leave it out when everything fits in one request.

## Repeat the test

This starts real agents and uses the plans that are signed in. It never signs in, and it takes the API keys of Claude and Codex out of the environment.

1. Get each Next.js project as a git folder without changes. Only tracked files are copied, and the folder stays as it is.
2. Look at the size first. This starts no agent:

   ```bash
   npm run brief-cost -- --count --out /tmp/brief-cost.json small=<folder> medium=<folder>
   ```

3. Measure. Claude fills every project, Codex and Cursor only the first one:

   ```bash
   npm run brief-cost -- --agents claude small=<folder> medium=<folder>
   npm run brief-cost -- --agents codex --mode accept-edits small=<folder>
   npm run brief-cost -- --agents cursor small=<folder>
   ```

4. The script prints the tables. It saves after each request to `docs/brief-cost.json`, or to the file of `--out`. Complete runs in that file are not done again, so use a new file to measure from the start. To add the medium project to these results, use `small=fixtures/bike-depot medium=<folder>`.

No new run starts once the Claude runs in the file cost $60 (`--budget`), or after a usage limit. A run that has started is finished.

Each run works like a user: a copy without `.carbon/briefs`, the brief skills added, the requests of **Ask agent** for the whole map, one chat until nothing is missing, and then **Accept**. In the place of the user, `scripts/brief-cost/permit.mjs` allows reading, drafts in the temporary folder and the brief script, and denies the rest. The results list what was denied.
