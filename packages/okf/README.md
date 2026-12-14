# @overdeck/okf

Read an [OKF](https://github.com/eltmon/okf) knowledge bundle or a Markdown wiki in your browser, laid out like a website: a reading-path sidebar, page headers, Previous and Next, backlinks and search. One command, local and read-only.

```bash
npx @overdeck/okf <path>
```

The command starts a small server on `127.0.0.1`, prints its address and opens it in your default browser. Press Ctrl-C to stop it.

## Options

```
Usage: overdeck-okf [path] [--port <n>] [--no-open]

  path         A wiki folder (it has index.md and log.md), a page inside one,
               or a project folder with a .okf.yml. Default: the current folder.
  --port <n>   Port to listen on (default 4650, or a free port when that is in use)
  --no-open    Print the address without opening a browser
```

## What a wiki folder needs

A wiki folder has an `index.md` (the home page) and a `log.md`. An OKF bundle and a Karpathy-style wiki both qualify. You can also pass:

- a page inside a wiki: the viewer opens on that page;
- a `.okf.yml` file, or a folder that holds one: the viewer opens the bundle its `bundle:` line names;
- a folder with exactly one wiki up to three levels below it.

## Links to a section

A heading can carry a stable ID: `## Two layers {#two-layers}`. Opening
`http://127.0.0.1:4650/?c=capture/kafka-capture-log#two-layers` jumps to the
bundle and scrolls to that section (`/p/<path>.md#<id>` works too). An ID that
no longer matches shows a notice naming it instead of silently doing nothing.
In an OKF bundle, every heading with an ID has a **Copy link to section**
button that copies the address `capture/kafka-capture-log#two-layers` — the
format the okf skill uses to cite a section ([eltmon/okf#14](https://github.com/eltmon/okf/issues/14)).

## Local and read-only

The server listens on `127.0.0.1` only and answers only `GET` and `HEAD`. It serves the files of the wiki and nothing else: no path outside the wiki folder, no dot folder such as `.git`. It writes no file. The page loads nothing from the internet: remote images show their alt text instead.

Requires Node.js 22 or newer. The package has no dependencies.

More: [overdeck.ai/configuration/knowledge](https://overdeck.ai/configuration/knowledge)
