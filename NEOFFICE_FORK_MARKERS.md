<!-- //// Neoffice — added file (no upstream equivalent) -->
# Neoffice fork markers

Upstream parent: `https://github.com/frappe/meet`. Everything that is ours carries a
`//// Neoffice` comment saying why; `grep -rn "////"` gives the map before a merge.
This file names what a comment cannot reach.

| File | What we changed, and why |
|---|---|
| `sfu-server/package.json` | JSON has no comments. The scripts `seance-smoke` and `test`: the tests of `src/seance` and `src/captions` run with `node --test`; upstream has none for the call server. |
| `sfu-server/.env.example` | The blocks `JWT_SECRET_PREVIOUS` / `SFU_ACCEPT_SHARED_SECRET`, `SEANCE_*` and `CAPTIONS_*`: the variables our own code reads. Upstream's lines are untouched. |
