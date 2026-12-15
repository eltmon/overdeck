## Linear agent live results

All 15 checks passed in the private test workspace. The first delegated start failed because the machine's personal Linear key belonged to a different workspace. After the key changed, a mention on the still-delegated issue started work. Removing and restoring the delegation alone did nothing.

Times are UTC on December 14, 2026 unless marked otherwise. The linked files contain the full IDs. The [runbook](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/docs/LINEAR-AGENT-LIVE-CHECK.md#findings-filed) lists six findings and their issues.

| Check | Status | Evidence | Observation |
| --- | --- | --- | --- |
| E-AC-1 | passed | [e-ac-1.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/e-ac-1.md) | Session `7bc20932` opened at 15:34:20.658. The first agent activity took 897 ms and planning started after the key fix. |
| E-AC-2 | passed | [e-ac-2.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/e-ac-2.md) | Session `bdcc38f0` opened at 15:58:59.010. The offline notice took 1057 ms. Work began 1216 ms after reconnect. |
| E-AC-3 | passed | [e-ac-3-4.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/e-ac-3-4.md) | The installer picked an answer at 15:45:24.078. Activity `dc4c5bd3` confirmed delivery 3115 ms later. The agent pushed the requested change. |
| E-AC-4 | passed | [e-ac-3-4.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/e-ac-3-4.md) | Activity `70c816a2` linked merge request !1 at 15:38:04.693. Response `bc93c9c0` confirmed the merge at 15:54:30.805, 448 seconds after it merged. |
| E-AC-5 | passed | [e-ac-5-6.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/e-ac-5-6.md) | The stop signal at 15:47:29.747 stopped the agent. Response `dcf3c77d` confirmed it 2022 ms later. |
| E-AC-6 | passed | [e-ac-5-6.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/e-ac-5-6.md) | Session `9fdbcf75` opened at 15:44:29.453. The Worker refused the second user within 726 ms. No agent or workspace appeared. |
| E-AC-7 | passed | [e-ac-7.txt](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/e-ac-7.txt) | The Worker rejected both invalid and stale webhooks with HTTP 401 at 15:56:27. The scan found no secrets or bodies in 20 events, including session `f58f00ae`. |
| E-AC-8 | passed | [e-ac-8.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/e-ac-8.md) | After reinstall at 15:30:34.913, the machine posted activity `5b954977` on **December 15 at 15:41:03.821**, 24 h 10 min 28.908 s later. The Worker tests also verified refresh and encrypted storage. |
| IC-1 | passed | [e-ac-1.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/e-ac-1.md) | Lookup by identifier returned a delegate for the issue in session `7bc20932` (opened at 15:34:20.658). The repeat mention target had no delegate. |
| IC-2 | passed | [ic-2-3.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/ic-2-3.md) | Linear accepted `[CandidateRepository!]!` for session `5c90df59` (opened at 15:48:55.045). No suggestions came back. Only one project qualified, so we could only check the fallback order. |
| IC-3 | passed | [ic-2-3.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/ic-2-3.md) | Prompt `6ae810ed` at 15:49:26.432 carried the option value in `content.body`. The existing decoder started work 857 ms later. |
| IC-4 | passed | [e-ac-1.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/e-ac-1.md) | Session `69087228` at 15:31:16.703 failed with a different workspace's key. The same issue started with the correct key. |
| D-6140-20 | passed | [install.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/install.md) | The 15:26:06.442 install in workspace `2bc0f8d3` survived the identity token revocation. Revoking the app at 15:28:30 removed it within 64 seconds. Reinstall succeeded. |
| Mention | passed | [mention.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/mention.md) | Session `bb9647af` opened at 15:40:24.667. A conversation replied after 11.135 seconds without starting an issue agent. |
| [PAN-6528](https://github.com/eltmon/overdeck/issues/6528) member check | passed | [install.md](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/install.md) | The second user received an invite to workspace `2bc0f8d3` at 15:39:20.157. After they joined, the list returned four entries including app users. Allow and disallow both exited 0. |

### Main dashboard isolation (AC-9)

At 15:47:20 UTC on December 15, the main dashboard still had no `integrations.linear` setting and no `llc` project. The SHA-256 digest of `tracker_keys.linear` matched the [preflight record](https://github.com/eltmon/overdeck/blob/b4a37d01d891dd02c6cb8c7729ea508236143e9e/.pan/uat/pan-6150/preflight.md).

| Measurement | SHA-256 |
| --- | --- |
| Before | `398f5257cbc1b453dd78dc7e8c2d77cf8b3a7f20eb1f3432752f887061533176` |
| After | `398f5257cbc1b453dd78dc7e8c2d77cf8b3a7f20eb1f3432752f887061533176` |
