# Contributing to LocalBooru

LocalBooru is licensed under the **GNU GPL v3.0 or later** (see `LICENSE`).
By submitting a contribution you agree that your changes will be licensed under
the GPL as well.

## How to contribute

1. Fork the repository and create a branch
2. Build & test your changes (`install.bat` on Windows, `install.sh` on
   Linux/macOS — see the README)
3. Open a pull request against `main`

## The PR request (and its limits)

**We ask that modified versions of LocalBooru be submitted as pull requests to
this repository**, so the project stays unified instead of fragmenting into
permanent forks.

To be transparent: that is a community request, not a legal obligation — no
license can force anyone to contribute upstream. What the GPL *does* require:

- If you **distribute** LocalBooru or a modified version (binary or source),
  you must also provide the complete source code, under the GPL, to everyone
  you distribute to.
- You may not add restrictions that override the GPL (no additional terms,
  no DRM, no "closed-source fork" clauses).

You are always free to run your own modified copy privately, and to publish
your modifications from your own fork with the source included — that's the
freedom the GPL exists to guarantee. We just prefer changes land here, where
they can be reviewed, discussed, and merged.

## Ground rules

- Keep the server dependency-light (actix-web + rusqlite are the core)
- No telemetry — the board is local and single-user by design
- Never commit credentials, `data/`, or `uploads/` (they're gitignored; keep
  it that way)
- `npm run fmt` formats the frontend (`static/`)