<div align="center">

# Open Election Data

**Free data on who's running and where they stand. Every position backed by a quote you can check.**

[Browse the API](https://n8peace.github.io/open-election-data/) · [How it's researched](#how-its-researched) · [Contribute research](CONTRIBUTING.md) · [Plain Ballot](https://plainballot.com)

</div>

Where candidates and ballot measures in the Nov 3, 2026 U.S. election stood on the same 18 issues (taxes, housing, abortion, guns, immigration, and more). Every position names a side of the issue, how strongly, a one-sentence summary, an exact quote, and the page it came from.

For reporters, researchers, teachers, and anyone building a voting tool.

**Coverage:** every race in California, plus U.S. House and Senate races in all 50 states ([live count](https://n8peace.github.io/open-election-data/v1/index.json)). About 1 in 6 candidates and measure choices has no positions (Dec 22, 2026).

**Status:** that election is over. The data stays up as a record of what candidates said before the vote, and a nightly job still rechecks the quotes.

## Use the data

A free, static API, rebuilt on every change. No key, no sign-up.

Who wanted what on energy in one California House race? With [jq](https://jqlang.org) installed, run:

```bash
curl -s https://n8peace.github.io/open-election-data/v1/contests/u-s-representative-ca-district-19.json \
  | jq -r '.contest.choices[] | select(.stances.energy) | "\(.name): \(.stances.energy.toward)\n  \"\(.stances.energy.quote)\"\n  \(.stances.energy.sourceUrl)"'
```

```text
Jimmy Panetta: faster emissions cuts
  "Climate change is real, it is urgent, and it demands action."
  https://panetta.house.gov/issues/environment
Peter Coe Verbica: cheaper energy
  "Request EPA waivers to allow broader gasoline availability"
  https://www.prnewswire.com/news-releases/united-states-congressional-candidate-peter-coe-verbica-unveils-25-point-federal-plan-to-help-make-california-affordable-again-302480699.html
```

More to fetch:

```bash
# The races for one district (here, California's 10th congressional district)
curl -s https://n8peace.github.io/open-election-data/v1/divisions/ca/cd-10.json

# Everything
curl -s https://n8peace.github.io/open-election-data/v1/all.json
```

| Endpoint | What it returns |
|---|---|
| `/v1/index.json` | What's here, counts, license |
| `/v1/issues.json` | The 18 issues and how each side is worded |
| `/v1/all.json` | Every contest |
| `/v1/contests/{id}.json` | One contest |
| `/v1/divisions/{state}/{key}.json` | The contests for one district |
| `/schema.json` | JSON Schema for a contest |

District keys follow U.S. Census districts: `ca/state`, `ca/cd-10` (U.S. House), `ca/sldu-9` (state senate), `ca/sldl-15` (state house or assembly), `ca/county-contra-costa`, `ca/place-oakland`, `ca/school-mount-diablo-unified`. The raw files are in [data/positions](data/positions).

<details>
<summary>The 18 issues</summary>

Taxes & services, wages & workers, trade & tariffs, debt & retirement, housing, schools, getting around, policing, criminal sentencing, immigration, guns, abortion, gender identity in sports and schools, marijuana, health care, energy & climate, voting rules, and how judges read the law. Each one is worded as two sides in [lib/issues.ts](lib/issues.ts).

</details>

In the data, `stances` holds a candidate's positions, `toward` is the side they lean to, `strength` is `lean` or `strong`, and `agreement` is how many research agents agreed.

`held` lists issues where we had a position that is under review, so it is not shown. Each entry has a `reason` and the old `sourceUrl`. The reasons are `source-changed` (the quote is no longer on the page we cited), `agents-disagreed` (a recheck did not agree), and `no-source-found` (a recheck found no source). A hold does not mean the candidate has no position. In `data/positions`, a hold from a recheck also keeps the old `position`. To restore it, a maintainer moves it back to `stances` and deletes the hold.

## How it's researched

- **Agents have to agree.** Independent agents on models from different AI companies each search and read on their own. A position is published when two of three agree and none disagree. Two more agents run when only one found something; ten run, and a majority decides, when they conflict.
- **Every quote is verified.** Each quote is fetched from its source and has to appear word for word, or it's thrown out. Every quote is rechecked nightly.
- **No guessing.** Not finding a source never counts as a vote. No agreement means the issue stays blank.
- **Never from party.** Positions come only from what a candidate said or did, never from their party, endorsements or what similar candidates believe.
- **Measures** are read from their official text: three models vote on which side a Yes vote moves each issue, and a No vote gets the opposite side.
- **Checked for bias.** Tests require that both sides of every issue are treated the same. A second check, where three models from different companies review pull requests for loaded wording and one-sided logic, ran until November 2026. It's paused, because GitHub now blocks the way it was started.
- **Corrections are public.** Anyone can report a claim. Fresh agents recheck a reported position, and a sourced correction they agree on is published here. Anything they can't settle stays open for a person.

The issue wording is in [lib/issues.ts](lib/issues.ts) and the agreement rules are in [lib/research/consensus.ts](lib/research/consensus.ts).

## What already exists

Good work is already out there, and this project learns from it:

- **[BallotReady](https://organizations.ballotready.org/ballotready-api)** offers candidates, measures and issue stances through a paid API for organizations.
- **[Vote Smart](https://www.votesmart.org/votesmart-api)** collects positions through its Political Courage Test (a survey candidates fill in), along with voting records and ratings.
- **[Ballotpedia](https://ballotpedia.org)** is the most complete record of who's running.
- **[Democracy Works](https://democracy.works/elections-api)** and **[Google Civic](https://developers.google.com/civic-information)** cover who's on the ballot and how to vote.
- **[FEC](https://api.open.fec.gov/developers/)** and **[OpenSecrets](https://www.opensecrets.org/open-data/api-documentation)** cover campaign money.
- **[coldix/elections](https://github.com/coldix/elections)** does sourced, open candidate positions for Australian elections.

This project adds a free, open dataset of where candidates stand, with a checkable quote behind every position: every covered race on the same issues, free for anyone to reuse.

## Research with your own AI plan

The research can run on your own Claude or ChatGPT subscription, so anyone can add coverage without paying for API credits.

```bash
npm install
cp .env.example .env.local        # set RESEARCH_MODELS; add AI_GATEWAY_API_KEY for the fallback
npm run research:state -- TX      # reads the state's certified candidate list, then researches every race
```

See [CONTRIBUTING.md](CONTRIBUTING.md). There's an open "research your state" issue for each state.

## License

- **Data** ([data/](data)): [Open Database License (ODbL) 1.0](DATA-LICENSE). Use it for anything, including commercial products, as long as you credit **Open Election Data** and share improvements to the database under the same license.
- **Code**: [AGPL-3.0](LICENSE).
- **Quotes** belong to the people and publications quoted and are included as short excerpts with their sources.

Suggested credit: *Candidate positions from Open Election Data (github.com/n8peace/open-election-data), ODbL.*

Research history before Sep 25, 2026 is in the [Plain Ballot repository](https://github.com/n8peace/plainballot), where this project started.
