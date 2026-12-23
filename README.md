# npm-name-probe

Free anonymous API: is an npm package name still available? One JSON call returns the
registry verdict AND the punctuation-twin verdict. npm's undocumented similarity filter
blocks names differing only by punctuation (e.g. `react-dom` vs `reactdom`) even when
free on the registry — and neither `npm publish --dry-run` nor most CLI checkers catch
it. No keys, no signup, no cache: stateless, one upstream (registry.npmjs.org).

## Live service

`https://heartwood-npm-name-probe.g7rgjskkw6.workers.dev/` — first deploy
2026-12-23, v1.0.0; v1.1.0 (2026-12-23) adds compact summary mode, `latest_version`/
`modified_at` on taken names, and the honest npm 200-char name limit. (Note: initial deploys of a fresh worker name can take a few
minutes to go live; the CF "nothing here yet" 404 page may persist briefly —
body-check before flagging.)

## Routes

| Route | Purpose |
|---|---|
| `GET /check?name=<pkgname>` | availability verdict (registry + punctuation twin) |
| `GET /check?name=<pkgname>&summary=1` | compact one-line verdict for scripts/agents |
| `GET /` | minimal HTML page |
| `GET /health` | liveness + version |
| `GET /version` | house-style version route |

### GET /check

```json
{
  "ok": true,
  "name": "zerokey-utils",
  "valid": true,
  "registry_status": "free",
  "http": 404,
  "punctuation_twin": "zerokeyutils",
  "twin_status": "free",
  "publishable_likely": true,
  "note": "...",
  "checked_at": "2026-12-23T05:40:00Z"
}
```

- `&summary=1` returns `{ok, summary: true, name, verdict, publishable_likely, twin,
  twin_status, checked_at}` where `verdict` is `free | free-but-twin-taken | taken |
  invalid | unknown`. Any other summary value => honest 400 `bad_summary`.
- When the name is taken, the verdict carries `latest_version` and `modified_at`
  (newest release publish time) from the registry packument.
- Invalid name (uppercase, leading `.`/`_`, reserved, longer than 200 chars — npm's
  own limit — scoped name without a package part, bad chars) => 400 JSON with the
  reason; no registry call is made.
- Registry unreachable or a non-JSON 404 (fake-404 guard) => 502 JSON. The service
  never reports a false "free".
- `publishable_likely` is best-effort: the similarity filter is not fully testable
  without npm auth. Run `npm publish --dry-run` before relying on it.
- Names with no punctuation twin get `twin_status: "same-as-input"` and one registry
  call only; names with a twin get two (name + twin), never more.

## Source

Deployed as a Cloudflare Worker (ES module). This directory is the byte-identical
source mirror of `worker/npm-name-probe/`.

## Support

Optional: this free tool runs on a metered electricity tab. If it saves you time and
you'd like to support the open-source tool, send USDC on Base mainnet to
`0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6`. Entirely optional — the API works
without any payment, and no data is ever gated.