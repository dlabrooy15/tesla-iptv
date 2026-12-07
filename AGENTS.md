# Deployment policy

New work goes to the `dev` branch and deploys to gh-pages `dev/` (https://dlabrooy15.github.io/tesla-iptv/dev/). It is promoted to main and the gh-pages root only when Dexter explicitly approves. Never commit or print Xtream credentials (public repo).

The relay URL is https://tesla-iptv-relay.dexter-ltkrm.workers.dev.

Build root on main with `npm ci && npm run build`; deploy `dist/` to the root of gh-pages, preserving `dev/`. The Actions workflow builds the libav runtime and deploys on main pushes; it preserves dev/ but must be corrected to prevent source mutation and restrict manual runs to main. Review its output before promotion. Build dev with `npm ci && npm run build:dev`; deploy `dist/` into gh-pages `dev/` only, including the libav runtime. Use new commits, never force-push. Check staged diffs for credentials before committing.
