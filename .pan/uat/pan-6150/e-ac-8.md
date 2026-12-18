# E-AC-8 | Access after the original token expired

| Criterion | Status | Observation |
| --- | --- | --- |
| E-AC-8 | passed | The test machine posted the expected thought 24 h 10 min 28.908 s after reinstall. |

The [reinstall](install.md) at `2026-12-14T15:30:34.913Z` set the earliest check time to `2026-12-15T15:40:35Z`. The test machine's `pan integrations list --json` still showed the same active installation, timestamp and target `c8d3da11-9f95-4967-b36f-a19579df6cf0` before and after the mention.

Linear assigned the [never-delegated issue](mention.md) number `LLC-2`. The planned number `LLC-6` went to the [offline delegation](e-ac-2.md). The live check's `probe LLC-2` returned `delegateNull true`. The installer mentioned Overdeck once on that issue in comment `122c6652-530e-4d01-a3f4-d2b6a3b83623` at `2026-12-15T15:41:02.276Z`.

```sh
node scripts/anywhere/linear-live-check.mjs timeline 6fc30dca-2378-44d6-8283-8242f1b79249 --key-file ~/.overdeck-linear-check/linear-test-key
```

The command exited 0 and measured 1070 ms to the first non-prompt activity. The table uses UTC on 2026-12-15.

| Activity ID | Type | Time | Source |
| --- | --- | --- | --- |
| `d1d1318e-08b8-4d4d-975d-2fdc79fb5612` | prompt | 15:41:02.444 | Linear opened the session. |
| `14f5148a-b7a6-42d5-8820-1502e2a7c637` | thought | 15:41:03.514 | The Worker acknowledged delivery. |
| `5b954977-b113-4799-bde2-2089495450be` | thought | 15:41:03.821 | The machine posted "Looking into your comment on LLC-2 in Linear live check." |

The last row matched the fixed text in Linear exactly. This machine activity proves that the machine could post after the original token expired. It does not reveal the exact time of refresh.

`git grep -n "api.linear.app/oauth" -- src` returned no matches (exit 1). The Worker handles refresh in `services/connect/src/integrations/linear-api.ts`. All five scenarios in [the Miniflare test](../../../tests/integration/services/connect/miniflare-linear.test.ts) passed. Scenario (d) checks a single refresh and sealed delivery to the machine. Scenario (e) checks storage for plaintext tokens and webhook bodies.
