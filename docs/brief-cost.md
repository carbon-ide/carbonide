# What the first fill of briefs costs

Measured on 2027-01-02 (UTC) with `npm run brief-cost`. All numbers of each request are in [brief-cost.json](brief-cost.json).

**In short:** at list prices, Claude filled a project with 63 short files for $2.24, in 5 requests and about 3 minutes. One with 149 longer files cost $6.83, in 9 requests and about 7 minutes. That is $0.036 and $0.046 for each file. Most of it pays for context that is not code.

**Not measured:** a complete fill with Codex, which stopped halfway, and Cursor, which is not signed in.

## Projects

| Project | Source | Commit | Code files | Files with a brief | Symbols | Features and capabilities | Briefs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| small | `fixtures/bike-depot` of this repository | `8e5f33158587` | 63 | 63 | 71 | 18 | 152 |
| medium | [shadcn-ui/taxonomy](https://github.com/shadcn-ui/taxonomy) | `298a8857c712` | 131 | 149 | 122 | 28 | 299 |

- **small** is the sample app of Carbonide, not the app of a customer. Its files are short, about 15 lines on average, so real projects can cost more for each file.
- **medium** is a public sample app with about 67 lines in each file. Its MDX texts and a few other files get a brief too, but are not counted as code files here.

## Complete first fills

The mean of the runs, with the range in parentheses.

| Project | Agent | Mode | Runs | Input | Cache writes | Cache reads | Output | Cost | Requests | Time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| small | Claude | Supervised | 2 | 3,862 | 140,047 (135,849 to 144,244) | 3,146,362 (2,984,438 to 3,308,285) | 24,379 (24,180 to 24,577) | $2.24 ($2.18 to $2.31) | 5 | 3.3 min (3.1 to 3.5) |
| medium | Claude | Supervised | 2 | 9,447 (7,859 to 11,035) | 437,203 (435,736 to 438,670) | 10,630,030 (9,673,918 to 11,586,141) | 58,739 (55,656 to 61,822) | $6.83 ($6.72 to $6.94) | 9 | 7.3 min (7.0 to 7.6) |

| Project | Agent | Cost per file | Cost per brief | Tokens per file |
| --- | --- | --- | --- | --- |
| small | Claude | $0.0356 ($0.0346 to $0.0366) | $0.0148 ($0.0144 to $0.0152) | 52,613 (49,980 to 55,247) |
| medium | Claude | $0.0458 ($0.0451 to $0.0466) | $0.0228 ($0.0225 to $0.0232) | 74,734 (68,359 to 81,110) |

- **Model.** Claude Code 2.1.358 with its default, `claude-opus-5-6`. It also used `claude-haiku-5-5` for small jobs of its own.
- **Prices.** The [list prices](https://platform.claude.com/docs/en/about-claude/pricing) of Claude Opus 5.6 on that day, for a million tokens: $4 input, $8 cache writes that last an hour, $0.20 cache reads, $20 output. The cost is the one that Claude reports, and these prices lead to the same sum.
- **Plan.** The runs used the plan that is signed in. There the fill counts toward the limits of the plan, and the dollars only show its size.
- **Setup.** The agent loads the skills, plugins and instructions of the user, as in the app. Another user starts with a smaller or larger context. The MCP servers from the settings of Carbonide are left out, and each of them would add its tools. These runs were also made without the four small tools `delegate_task`, `wait_for_task`, `show_visual` and `theme_format`, which the app offers in such a chat. So each call had a slightly smaller context than in the app. The script offers them now, and denies a task for another agent.
- **Denied commands.** In each run the script refused one or two harmless commands of the agent, which then read the files in another way. That made these runs a little more expensive.

## Runs that did not finish

| Agent | Mode | Started (UTC) | Requests | Input | Cache writes | Cache reads | Output | Cost | Why |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude | Supervised | 04:35 | 1 | 2,207 | 65,870 | 537,425 | 8,174 | $0.79 | A mistake in the script refused the draft in `/tmp`. Fixed |
| Codex | Supervised | 04:49 | 1 | 2,726 | not reported | 9,344 | 103 | not reported | The script refused a harmless command, which ends the turn in Codex. Fixed |
| Codex | Supervised | 04:50 | 1 | 9,915 | not reported | 65,538 | 1,293 | not reported | Codex works read-only in Supervised and did not ask to write |
| Codex | Accept edits | 04:54 | 4 | 32,004 | not reported | 617,925 | 7,555 | not reported | 129 briefs in 3 requests. The fourth ended without any |
| Codex | Accept edits | 04:57 | 4 | 31,501 | not reported | 460,621 | 5,911 | not reported | 81 briefs in 2 requests. The next ended without any, twice |

- **Codex** used its default, `gpt-6-luna`. It reports neither cache writes nor a cost, so there is no amount in dollars. In both runs with Accept edits it said that it still had to write the briefs, and ended its turn. These two are partial fills, so they say nothing about the cost of a complete one.
- **Cursor was not measured.** It is not signed in for its SDK on this computer. The script can read its tokens, but no run was made.
- All Claude runs together cost $18.94 of the $60 that were allowed.

## What uses the tokens

By price, cache writes are about half of a fill in both projects. Cache reads are 28% in the small one and 31% in the medium one, and output is 22% and 17%. Each text is written to the cache once, and then read again with every later call of the chat.

"Once" counts each part when it enters the context. "Each call" counts it again for every call that had it.

| Part of the context | Small, once | Small, each call | Medium, once | Medium, each call |
| --- | --- | --- | --- | --- |
| System prompt, tools and instructions at the start | 24% | 35% | 9% | 18% |
| Added later without a message, such as tools, reminders and hidden thinking | 43% | 35% | 32% | 32% |
| Code that it read | 8% | 8% | 38% | 32% |
| What the agent wrote | 12% | 9% | 10% | 8% |
| Output of the brief script | 8% | 7% | 7% | 6% |
| Requests of Carbonide | 3% | 2% | 2% | 2% |
| Text of the two skills | 2% | 3% | 1% | 2% |

The size of the context is exact. How it is split is an estimate by the length of the texts.

- **Much of it is not about the project.** The first two rows are about two thirds in the small project, and 40% to 50% in the medium one.
- **Code matters once files are longer.** It is 8% with about 15 lines in each file, and about a third with 67. The skills are 3% at most.
- **Each request starts at a price.** The last request of the small project had one brief and cost $0.21 and $0.22. It added about 10,000 tokens to the context, although its texts have only a small part of that. Claude starts again for each turn and seems to add its tools and reminders again.
- **A long chat gets more expensive.** All requests go to one chat. In the medium project it grew to about 340,000 to 370,000 tokens in 8 requests, and each further request for 20 files read 180,000 to 390,000 tokens more than the one before.
- **Then Claude seems to shorten the chat, which costs too.** After request 8 the context was much smaller in both runs. That request had only 9 files and 11 features and capabilities, but was the most expensive one, with $1.15 and $1.25.

## What could make it cheaper

Each of these needs a ticket of its own. None of them was measured.

1. **Start a new chat after 3 or 4 requests.** In the medium project the first request cost about $0.82, the second to fourth $0.58 to $0.69, and the later ones more again. The mean for a request was lowest, $0.67 to $0.69, when a chat had 3 or 4 of them. This also avoids the expensive moment when Claude shortens a full chat.
2. **Send more than 20 names when they are small.** The fifth request of the small project was there for one brief only. Features and capabilities could count less than files.
3. **Start the agent with less.** A fill needs no plugins, MCP servers or skills of the user. Leaving them out would make the first two rows of the table smaller.
4. **Offer a smaller model for a fill.** Claude Sonnet 5.6 has half the price of Opus 5.6 for every kind of token. Somebody has to compare the quality of the lines.
5. **Do not ask for a suggested next prompt after a fill.** Carbonide turns that on for every turn but the first, and it probably reads the whole context once more.

Two problems came up that are not about the cost and need tickets too: **Ask agent** can end without briefs when Codex is in Supervised, the default mode, and Codex can stop halfway in Accept edits.

## Estimate for 10,000 files

**This is an estimate from two projects with up to 149 files, not a measurement.** No such fill was run.

| Way | Estimate with Claude Opus 5.6 |
| --- | --- |
| Cost per file of the medium project, times 10,000 | **$451 to $466** |
| Cost per file of the small project, times 10,000 | $346 to $366 |
| 500 requests like the first 4 of the medium project, with a new chat after every 4 | $335 to $346 |
| 500 requests like the first of the medium project, each in a new chat | $406 to $414 |

So expect **about $460** as Carbonide works today, and $350 when files are very short. The medium project is the better guide, because its files are longer and its chat got so long that Claude shortened it, as would happen again and again in a large project. Files with more than about 70 lines on average cost more than this. The last two rows leave out features and capabilities.

It takes at least 500 requests for the files, and 600 to 800 with features and capabilities in the same proportion as here. That is 8 to 9 hours of work for the agent, and someone has to click **Ask agent** each time.

## Should Carbonide show an estimate before a first fill?

**Yes.** The small project cost over $2 and the medium one almost $7, and a large one can use up a plan.

- Show the number of files, briefs and requests. Carbonide knows these exactly, without an agent.
- Show a rough range for the cost only for Claude, with the model and the date of its prices, and call it an estimate. A file of the medium project cost almost 30% more than one of the small project, so a single number would look more exact than it is.
- For Codex and Cursor, show only the number of requests until a complete fill was measured.
- Leave it out when everything fits in one request.

## Repeat the test

This starts real agents and uses the plans that are signed in. It never signs in, and it takes the API keys of Claude and Codex out of the environment. It also refuses a Claude or Codex that is signed in with a key.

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

4. The script prints the tables. It saves after each request to `docs/brief-cost.json`, or to the file of `--out`. Complete runs in that file with the same `--model` and `--mode` are not done again, so use a new file to measure from the start. The projects here were `small=fixtures/bike-depot` and a clone of `shadcn-ui/taxonomy` at the commit above. `--source <name>=<url>` sets where a project is from in the report.

No new run starts once the Claude runs in the file cost $60 (`--budget`), or after a usage limit. A run that has started is finished. Ctrl+C stops the agent, removes the copy of the project and keeps what was measured.

Each run works like a user: a copy without `.carbon/briefs` and `.carbon/skills`, the brief skills of the app added, the requests of **Ask agent** for the whole map, one chat until nothing is missing, and then **Accept**. In the place of the user, `scripts/brief-cost/permit.mjs` allows reading in the project and the temporary folder, drafts in the temporary folder and the brief script, and denies the rest. Where a shell could still change the name of a draft or the text for `bash -c`, such as through a pattern or a variable, it denies the command too. It also denies `test`, `file` and `mktemp`, which are rarely needed and can do more than read. The results list what was denied.

**Measure only projects that you trust.** The rules look at the text of a command. They are not a sandbox, so a project that wants to mislead the agent could still get it to read a private file, for example through a list of file names.
