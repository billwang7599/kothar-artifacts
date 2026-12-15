# Kothar Artifacts

The Artifacts extension for [Kothar](https://github.com/billwang7599/kothar), a desktop app for running coding agents.

What agents make for you to look at, use or keep: pages, small apps, React components, SVGs, diagrams and documents, kept per space with every version and run in a sandbox.

## Installing it

In Kothar, open Settings → Extensions, turn on Community extensions, and install Artifacts from the Marketplace.
It's a community extension: it uses only Kothar's public
[extension API](https://github.com/billwang7599/kothar/blob/main/packages/extension-api/index.ts), the same one
anyone's extension uses. `manifest.json` lists everything it does through that API (`uses`), and Kothar shows that
list before you turn it on.

Artifacts used to come with Kothar. An install from then is offered it once, with an Install button, and
everything it saved (its settings and its files in Kothar's folder) is picked up again as it was.

## Working on it

You need Node 26 or later.

```sh
npm install
npm run kothar      # fetches Kothar's source at the ref in .kothar-ref into ./kothar (or set KOTHAR_DIR)
npm run typecheck   # against Kothar's extension API
npm test            # on Kothar's own core and its fake engine; no real models
npm run build       # bundles src/ into main.mjs
npm run check       # checks main.mjs and manifest.json with Kothar's own checks
```

The tests start Kothar's core with this extension, as Kothar runs it. They never call a real model or engine.

To try a change in Kothar, build it, copy `manifest.json` and `main.mjs` into `<Kothar's folder>/community/artifacts/`,
and restart Kothar.

## Releases

Bump `version` in `manifest.json`, then push a tag of the same version (`v1.2.0` for `1.2.0`). The release workflow
typechecks, tests, builds and checks, then publishes `manifest.json` and `main.mjs` as the release's assets, the
Marketplace's release format. Kothar offers the new version as an update; it never checks GitHub on its own.

## License

MIT. Kothar itself is under its own license.
