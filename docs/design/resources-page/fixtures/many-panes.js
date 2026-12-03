// Fixture "many-panes" for the PAN-5857 Resources page mockup. Generated from the raw captures in
// .tmp/design/resources-page/fixtures/raw/ (gitignored). See meta.provenance.
window.MOCK_FIXTURES = window.MOCK_FIXTURES || {};
window.MOCK_FIXTURES['many-panes'] = {
 "meta": {
  "name": "many-panes",
  "description": "The live payload of 2026-12-02T22:55:32Z: 111 agent rows, 57 of them Herdr panes with no Overdeck metadata. The operator saw 97 the same day; this capture is the same failure.",
  "capturedAt": "2026-12-02T22:55:32Z",
  "measuredAt": {
   "dfAndDockerSummary": "2026-12-02T22:55:32Z",
   "duDockerPsAndMtimes": "2026-12-02T23:19:00Z"
  },
  "priceSource": "Fly shared-cpu-2x 2 GB = $13.39/month (quoted in #5840); $/h = monthly ÷ 730. Sprite figures are sample.",
  "provenance": "payload = raw GET /api/resources capture (trimmed, untagged) plus payload.history = raw GET /api/resources/history/24h. overlay = the proposed payload additions; every overlay leaf is { value, source: \"measured\" | \"sample\", note? }. A whole record shares one tag when all its fields share one source.",
  "extraOverlayKeys": [
   "agentStats (#5843)",
   "unownedProcesses (#5843/#5844)",
   "history24h (#5847)"
  ]
 },
 "payload": {
  "updatedAt": "2026-12-02T22:55:32.544Z",
  "agents": [
   {
    "id": "w8G:p1",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee45501",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w8W:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee49752",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w8Z:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/hoff-myn-1105-wt",
    "terminalId": "term_6619b6cee5ece3",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "wDS:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee66df4",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w18E:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee68965",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1HG:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee6a706",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1K3:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee6c787",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1KP:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee6f6e8",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1K0:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee72df9",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1MD:p1",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee7f04a",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1XR:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee81dcb",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1YA:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee843ec",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1YF:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee870fd",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1YJ:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee89dde",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1YM:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cee8c99f",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1YP:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6ceec5e110",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1YQ:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6ceecaa111",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1YS:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6ceed45e12",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1YX:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6ceedebe13",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1Z8:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6ceee39014",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1Z9:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6ceee7a515",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w1ZC:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6ceeee1e16",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w211:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6ceef48a17",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w219:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6ceefc8618",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w27R:p3",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/hoff-pan-5498",
    "terminalId": "term_6619b6cef080519",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w28D:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/hoff-pan-5516",
    "terminalId": "term_6619b6cef29e11a",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w28F:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/hoff-pan-5520",
    "terminalId": "term_6619b6cef396c1b",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w28H:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/hoff-pan-5522",
    "terminalId": "term_6619b6cef4db61c",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w28K:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/hoff-pan-5519",
    "terminalId": "term_6619b6cef5d051d",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2BY:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cef7a471e",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2CE:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cef8bd71f",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2CS:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cef9e1120",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2F7:p8",
    "issueId": "MIN-1161",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-sonnet-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1161",
    "terminalId": "term_6619fbf9c1f1ede",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1161",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2F7:pA",
    "issueId": "MIN-1161",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1161",
    "terminalId": "term_661a089a8bd69ec",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1161",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2F8:p4",
    "issueId": "PAN-5687",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/hoff-pan-5687",
    "terminalId": "term_661ad7851f15b110",
    "lastActivity": "2026-12-02T21:59:27.154Z",
    "resourceStats": {
     "issueId": "PAN-5687",
     "status": "working",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 56,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2F9:p6",
    "issueId": "MIN-1162",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1162",
    "terminalId": "term_6619b8633954e59",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1162",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2F9:p7",
    "issueId": "MIN-1162",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1162",
    "terminalId": "term_6619bcb03070772",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1162",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pF",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/overdeck",
    "terminalId": "term_6619b6fb9ca3250",
    "lastActivity": "2026-12-02T22:49:38.743Z",
    "resourceStats": {
     "issueId": "",
     "status": "working",
     "statusChip": {
      "state": "working",
      "idleMinutes": 5,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pG",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/dfai-gauntlet-fort3d",
    "terminalId": "term_6619b77c283e852",
    "lastActivity": "2026-12-02T21:42:14.390Z",
    "resourceStats": {
     "issueId": "",
     "status": "working",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 73,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pH",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/hoff-myn-ops-docs",
    "terminalId": "term_6619b798b0ea653",
    "lastActivity": "2026-12-02T22:36:53.988Z",
    "resourceStats": {
     "issueId": "",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 18,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pJ",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "idle",
    "workspace": "/home/eltmon/Projects",
    "terminalId": "term_6619baa3322cb5d",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "idle",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pK",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/dfai",
    "terminalId": "term_6619bb0e2340762",
    "lastActivity": "2026-12-02T21:43:46.421Z",
    "resourceStats": {
     "issueId": "",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 71,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pM",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-fable-5-2",
    "state": "blocked",
    "workspace": "/home/eltmon/Projects",
    "terminalId": "term_6619bc17fcb206b",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "blocked",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pN",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "idle",
    "workspace": "/home/eltmon/Projects/overdeck",
    "terminalId": "term_6619bd062175277",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "idle",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pP",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-sonnet-5-5",
    "state": "blocked",
    "workspace": "/home/eltmon/Projects/dfai",
    "terminalId": "term_6619be71bb34b7d",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "blocked",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pQ",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/dfai-recap-earthenbrew",
    "terminalId": "term_6619be90d73587e",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pS",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/overdeck",
    "terminalId": "term_661acfcd10b1010d",
    "lastActivity": "2026-12-02T22:33:05.154Z",
    "resourceStats": {
     "issueId": "",
     "status": "working",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 22,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pT",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/overdeck",
    "terminalId": "term_661ad422e685f10e",
    "lastActivity": "2026-12-02T22:33:15.303Z",
    "resourceStats": {
     "issueId": "",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 22,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pV",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/overdeck",
    "terminalId": "term_661ad5ceb4e2010f",
    "lastActivity": "2026-12-02T22:44:03.937Z",
    "resourceStats": {
     "issueId": "",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 11,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FA:pW",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/overdeck",
    "terminalId": "term_661ae57e9c39a123",
    "lastActivity": "2026-12-02T22:53:08.822Z",
    "resourceStats": {
     "issueId": "",
     "status": "done",
     "statusChip": {
      "state": "working",
      "idleMinutes": 2,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FB:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/hoff-pan-5680",
    "terminalId": "term_6619b6cf0af1933",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FC:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/hoff-pan-5681",
    "terminalId": "term_6619b6cf0e79134",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FP:p5",
    "issueId": "MIN-1147",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1147",
    "terminalId": "term_6619bcb12141a73",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1147",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FP:p7",
    "issueId": "MIN-1147",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1147",
    "terminalId": "term_6619d94f20e66a9",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1147",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FV:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1142",
    "terminalId": "term_6619b6cf15a2339",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2FV:p4",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1142",
    "terminalId": "term_6619b6cf172473a",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2G7:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf19a373b",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2G0:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf1c10a3c",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2H4:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf1d7ee3d",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2HE:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf1eec83e",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2HJ:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf206093f",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2HR:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf21e0240",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2HV:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf227ef41",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2H0:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf246af42",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2J4:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf259ef43",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2JC:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf2643e44",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2JJ:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf2768d45",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2JT:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf27f2146",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2J0:p2",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon",
    "terminalId": "term_6619b6cf2891c47",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2KK:p3",
    "issueId": "MIN-1198",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-sonnet-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1198",
    "terminalId": "term_661a16551b6d9107",
    "lastActivity": "2026-12-02T22:24:51.180Z",
    "resourceStats": {
     "issueId": "MIN-1198",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 30,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2KM:p3",
    "issueId": "MIN-1199",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-sonnet-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1199",
    "terminalId": "term_6619c51d6ff218e",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1199",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2KM:p9",
    "issueId": "MIN-1199",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1199",
    "terminalId": "term_661a10540ef2bfd",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1199",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2KN:p3",
    "issueId": "MIN-1200",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1200",
    "terminalId": "term_6619c0cc3ce9585",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1200",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2KN:p8",
    "issueId": "MIN-1200",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1200",
    "terminalId": "term_661a084aa3f56ea",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1200",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2KR:p1",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1175",
    "terminalId": "term_6619bc079dcca69",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2KS:p1",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1169",
    "terminalId": "term_6619bc5a8f2286c",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2KY:p2",
    "issueId": "PAN-5805",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/hoff-pan-5805",
    "terminalId": "term_6619bf2a50bbc80",
    "lastActivity": "2026-12-02T22:42:03.438Z",
    "resourceStats": {
     "issueId": "PAN-5805",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 13,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2M5:p2",
    "issueId": "MIN-1203",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1203",
    "terminalId": "term_6619d49f318f99f",
    "lastActivity": "2026-12-02T22:13:49.430Z",
    "resourceStats": {
     "issueId": "MIN-1203",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 41,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2M5:p5",
    "issueId": "MIN-1203",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1203",
    "terminalId": "term_661a1755b51fa109",
    "lastActivity": "2026-12-02T22:15:11.669Z",
    "resourceStats": {
     "issueId": "MIN-1203",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 40,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2ME:p2",
    "issueId": "MIN-1202",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-sonnet-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1202",
    "terminalId": "term_6619ef24a0fa1c4",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1202",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2ME:p4",
    "issueId": "MIN-1202",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1202",
    "terminalId": "term_6619fa403bcfadb",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1202",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MG:p3",
    "issueId": "PAN-5455",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5455",
    "terminalId": "term_6619f7a8d23b3d7",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "PAN-5455",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MG:p4",
    "issueId": "PAN-5455",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5455",
    "terminalId": "term_661a1126b8f6fff",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "PAN-5455",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MG:p5",
    "issueId": "PAN-5455",
    "role": "test",
    "harness": "claude-code",
    "model": "claude-sonnet-5",
    "state": "idle",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5455",
    "terminalId": "term_661a136d98e5f104",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "PAN-5455",
     "status": "idle",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MH:p2",
    "issueId": "MIN-1145",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1145",
    "terminalId": "term_6619f29442987cd",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1145",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MH:p3",
    "issueId": "MIN-1145",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1145",
    "terminalId": "term_6619fd81360d1e0",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1145",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MN:p4",
    "issueId": "MIN-1201",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-sonnet-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1201",
    "terminalId": "term_661a16a6d441f108",
    "lastActivity": "2026-12-02T22:25:12.623Z",
    "resourceStats": {
     "issueId": "MIN-1201",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 30,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MN:p5",
    "issueId": "MIN-1201",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1201",
    "terminalId": "term_661a17fd751dd10a",
    "lastActivity": "2026-12-02T22:18:04.416Z",
    "resourceStats": {
     "issueId": "MIN-1201",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 37,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MS:p2",
    "issueId": "MIN-1204",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-sonnet-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1204",
    "terminalId": "term_661a0bce58c78f0",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1204",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MS:p3",
    "issueId": "MIN-1204",
    "role": "review",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/myn/workspaces/feature-min-1204",
    "terminalId": "term_661a0d364e7e1f5",
    "lastActivity": "2026-12-02T19:22:01.586Z",
    "resourceStats": {
     "issueId": "MIN-1204",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 213,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MV:p3",
    "issueId": "PAN-5799",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5799",
    "terminalId": "term_661a134e99bb0103",
    "lastActivity": "2026-12-02T22:39:43.346Z",
    "resourceStats": {
     "issueId": "PAN-5799",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 15,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MW:p5",
    "issueId": "PAN-5834",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-sonnet-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5834",
    "terminalId": "term_661a11bfa5438100",
    "lastActivity": "2026-12-02T22:50:24.252Z",
    "resourceStats": {
     "issueId": "PAN-5834",
     "status": "done",
     "statusChip": {
      "state": "working",
      "idleMinutes": 5,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2MX:p2",
    "issueId": "PAN-5815",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/hoff-pan-5815",
    "terminalId": "term_661a0f2ba5235f9",
    "lastActivity": "2026-12-02T22:48:06.168Z",
    "resourceStats": {
     "issueId": "PAN-5815",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 7,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2N2:p2",
    "issueId": "PAN-5851",
    "role": "conversation",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "idle",
    "workspace": "/home/eltmon/Projects/hoff-pan-5851",
    "terminalId": "term_661ad8d1a19a1112",
    "lastActivity": "2026-12-02T22:23:51.090Z",
    "resourceStats": {
     "issueId": "PAN-5851",
     "status": "idle",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 31,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2N3:p5",
    "issueId": "PAN-5853",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5853",
    "terminalId": "term_661ae042f4e8211b",
    "lastActivity": "2026-12-02T22:50:11.606Z",
    "resourceStats": {
     "issueId": "PAN-5853",
     "status": "done",
     "statusChip": {
      "state": "working",
      "idleMinutes": 5,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2N5:p2",
    "issueId": "PAN-5856",
    "role": "plan",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5856",
    "terminalId": "term_661ae02a0cc9711a",
    "lastActivity": "2026-12-02T22:17:43.283Z",
    "resourceStats": {
     "issueId": "PAN-5856",
     "status": "working",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 37,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2N5:p4",
    "issueId": "PAN-5856",
    "role": "worker",
    "harness": "codex",
    "model": "gpt-6-sol",
    "state": "idle",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5856",
    "terminalId": "term_661ae669a62c5128",
    "lastActivity": "2026-12-02T22:45:39.477Z",
    "resourceStats": {
     "issueId": "PAN-5856",
     "status": "idle",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 9,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2N6:p2",
    "issueId": "PAN-5852",
    "role": "plan",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5852",
    "terminalId": "term_661ae394ecd8d11e",
    "lastActivity": "2026-12-02T22:32:59.960Z",
    "resourceStats": {
     "issueId": "PAN-5852",
     "status": "working",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 22,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2N7:p2",
    "issueId": "PAN-5430",
    "role": "plan",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5430",
    "terminalId": "term_661ae506575b8122",
    "lastActivity": "2026-12-02T22:39:26.885Z",
    "resourceStats": {
     "issueId": "PAN-5430",
     "status": "working",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 16,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2N8:p1",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5849",
    "terminalId": "term_661ae5db25770124",
    "lastActivity": "2026-12-02T22:43:04.501Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 12,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2N8:p2",
    "issueId": "PAN-5849",
    "role": "plan",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5849",
    "terminalId": "term_661ae5dbd2996125",
    "lastActivity": "2026-12-02T22:43:14.632Z",
    "resourceStats": {
     "issueId": "PAN-5849",
     "status": "working",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 12,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2N9:p1",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5850",
    "terminalId": "term_661ae5ff5646d126",
    "lastActivity": "2026-12-02T22:43:42.533Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 11,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2N9:p2",
    "issueId": "PAN-5850",
    "role": "plan",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5850",
    "terminalId": "term_661ae600544a7127",
    "lastActivity": "2026-12-02T22:43:53.507Z",
    "resourceStats": {
     "issueId": "PAN-5850",
     "status": "working",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 11,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2NA:p1",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5448",
    "terminalId": "term_661ae6975a8a1129",
    "lastActivity": "2026-12-02T22:46:21.979Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 9,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2NA:p2",
    "issueId": "PAN-5448",
    "role": "plan",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5448",
    "terminalId": "term_661ae698611e112a",
    "lastActivity": "2026-12-02T22:46:30.495Z",
    "resourceStats": {
     "issueId": "PAN-5448",
     "status": "working",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 9,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2NB:p1",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5836",
    "terminalId": "term_661ae6a7f8a6912b",
    "lastActivity": "2026-12-02T22:46:39.353Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 8,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2NB:p2",
    "issueId": "PAN-5836",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-sonnet-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5836",
    "terminalId": "term_661ae6a81449c12c",
    "lastActivity": "2026-12-02T22:46:47.625Z",
    "resourceStats": {
     "issueId": "PAN-5836",
     "status": "working",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 8,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2NC:p1",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/overdeck",
    "terminalId": "term_661ae6b0b1ee112d",
    "lastActivity": "2026-12-02T22:46:48.456Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 8,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2NC:p2",
    "issueId": "sequencer-runner",
    "role": "work",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "done",
    "workspace": "/home/eltmon/Projects/overdeck",
    "terminalId": "term_661ae6b534d5412e",
    "lastActivity": "2026-12-02T22:48:49.030Z",
    "resourceStats": {
     "issueId": "sequencer-runner",
     "status": "done",
     "statusChip": {
      "state": "idle",
      "idleMinutes": 6,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2ND:p1",
    "role": "work",
    "harness": "unknown",
    "model": "unknown",
    "state": "unknown",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5857",
    "terminalId": "term_661ae81fb5e9412f",
    "lastActivity": "2026-12-02T22:53:13.390Z",
    "resourceStats": {
     "issueId": "",
     "status": "unknown",
     "statusChip": {
      "state": "working",
      "idleMinutes": 2,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   },
   {
    "id": "w2ND:p2",
    "issueId": "PAN-5857",
    "role": "plan",
    "harness": "claude-code",
    "model": "claude-opus-5-5",
    "state": "working",
    "workspace": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5857",
    "terminalId": "term_661ae82117dae130",
    "lastActivity": "2026-12-02T22:53:19.448Z",
    "resourceStats": {
     "issueId": "PAN-5857",
     "status": "working",
     "statusChip": {
      "state": "working",
      "idleMinutes": 2,
      "fanOut": false
     },
     "rootPid": null,
     "processCount": 0,
     "cpuPercent": 0,
     "memoryBytes": 0,
     "burnUsdPerHour": 0,
     "totalUsd": 0
    }
   }
  ],
  "coreServices": [
   {
    "id": "dashboard",
    "label": "Dashboard server",
    "status": "running",
    "cpuPercent": 0,
    "memoryBytes": 1959587840,
    "memberCount": 1,
    "nodeVersion": "v22.22.0",
    "uptime": "3h 33m",
    "uptimeSeconds": 12813,
    "eventLoopP99Ms": 426.25,
    "actions": [
     {
      "label": "Metrics",
      "href": "/api/metrics/summary",
      "method": "GET"
     }
    ]
   },
   {
    "id": "deacon",
    "label": "Deacon",
    "status": "running",
    "cpuPercent": 0,
    "memoryBytes": 0,
    "memberCount": 1,
    "pid": 365146,
    "lastTickAgeSeconds": 15,
    "lastRunError": null,
    "actions": [
     {
      "label": "Status",
      "href": "/api/deacon/status",
      "method": "GET"
     },
     {
      "label": "Logs",
      "href": "/api/deacon/logs",
      "method": "GET"
     },
     {
      "label": "Patrol",
      "href": "/api/deacon/patrol",
      "method": "POST"
     }
    ]
   },
   {
    "id": "support-fleet",
    "label": "Support fleet",
    "status": "unknown",
    "cpuPercent": 0,
    "memoryBytes": 0,
    "memberCount": 0,
    "members": [],
    "actions": []
   }
  ],
  "containers": [],
  "stacks": [],
  "volumes": [],
  "forecast": {
   "stacks": [],
   "headroom": {
    "freeRamBytes": 7508623360,
    "loadHeadroom": 30
   }
  },
  "hostVitals": {
   "stale": false,
   "cpu": {
    "percent": 70,
    "load": [
     29.94,
     null,
     null
    ],
    "spark": [
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70,
     70
    ]
   },
   "mem": {
    "usedBytes": 59726438400,
    "availableBytes": 7508623360,
    "swapUsedBytes": 8589811712,
    "swapTotalBytes": 8589930496
   },
   "disk": {
    "usedBytes": 0,
    "freeBytes": 0,
    "reclaimableBytes": 0
   },
   "docker": {
    "containers": 0,
    "running": 0,
    "stacks": 0,
    "networks": 0,
    "networkPool": {
     "used": 0,
     "total": 31
    },
    "stale": false
   },
   "agents": {
    "sessions": 111,
    "active": 111,
    "idleOver15m": 91,
    "burnUsdPerHour": 0,
    "hypotheticalUsdPerHour": 0,
    "totalUsd": 0
   }
  },
  "hostProcesses": [
   {
    "id": "node:planning-pan-5850:host",
    "family": "node",
    "label": "node",
    "owner": {
     "label": "spawned by planning-pan-5850",
     "agentId": "planning-pan-5850"
    },
    "pidCount": 5,
    "pids": [
     3924118,
     4172604,
     4172606,
     4172607,
     4172609
    ],
    "cpuPercent": 90.4,
    "memoryBytes": 153980928,
    "peakCpuPercent": 96.9,
    "peakMemoryBytes": 154374144
   },
   {
    "id": "node:agent-pan-5834:host",
    "family": "node",
    "label": "node",
    "owner": {
     "label": "spawned by agent-pan-5834",
     "agentId": "agent-pan-5834"
    },
    "pidCount": 5,
    "pids": [
     3316065,
     3316066,
     3454789,
     3971043,
     3971044
    ],
    "cpuPercent": 1.1,
    "memoryBytes": 421306368,
    "peakCpuPercent": 1.1,
    "peakMemoryBytes": 421306368
   },
   {
    "id": "node:conv-20261202-4876:host",
    "family": "node",
    "label": "node",
    "owner": {
     "label": "spawned by conv-20261202-4876",
     "agentId": "conv-20261202-4876"
    },
    "pidCount": 3,
    "pids": [
     1748931,
     4021754,
     4021756
    ],
    "cpuPercent": 0.6,
    "memoryBytes": 188485632,
    "peakCpuPercent": 0.6,
    "peakMemoryBytes": 188485632
   },
   {
    "id": "node:conv-20261202-e482:host",
    "family": "node",
    "label": "node",
    "owner": {
     "label": "spawned by conv-20261202-e482",
     "agentId": "conv-20261202-e482"
    },
    "pidCount": 3,
    "pids": [
     3144370,
     3506330,
     3506334
    ],
    "cpuPercent": 0.5,
    "memoryBytes": 223162368,
    "peakCpuPercent": 0.5,
    "peakMemoryBytes": 223162368
   },
   {
    "id": "node:conv-20261129-999d:host",
    "family": "node",
    "label": "node",
    "owner": {
     "label": "spawned by conv-20261129-999d",
     "agentId": "conv-20261129-999d"
    },
    "pidCount": 3,
    "pids": [
     2249042,
     3606784,
     3606785
    ],
    "cpuPercent": 0.5,
    "memoryBytes": 292306944,
    "peakCpuPercent": 0.5,
    "peakMemoryBytes": 292306944
   },
   {
    "id": "node:conv-20261202-b27a:host",
    "family": "node",
    "label": "node",
    "owner": {
     "label": "spawned by conv-20261202-b27a",
     "agentId": "conv-20261202-b27a"
    },
    "pidCount": 3,
    "pids": [
     2359633,
     3369922,
     3369923
    ],
    "cpuPercent": 0.4,
    "memoryBytes": 273817600,
    "peakCpuPercent": 173.5,
    "peakMemoryBytes": 3530412032
   },
   {
    "id": "vitest workers:agent-pan-5853:host",
    "family": "vitest workers",
    "label": "vitest workers",
    "owner": {
     "label": "spawned by agent-pan-5853",
     "agentId": "agent-pan-5853"
    },
    "pidCount": 5,
    "pids": [
     3712768,
     3712772,
     3712773,
     3712848,
     3712849
    ],
    "cpuPercent": 0.4,
    "memoryBytes": 253665280,
    "peakCpuPercent": 0.4,
    "peakMemoryBytes": 253665280
   },
   {
    "id": "vitest workers:agent-pan-5799:host",
    "family": "vitest workers",
    "label": "vitest workers",
    "owner": {
     "label": "spawned by agent-pan-5799",
     "agentId": "agent-pan-5799"
    },
    "pidCount": 4,
    "pids": [
     3852963,
     3852964,
     3853143,
     3853144
    ],
    "cpuPercent": 0.4,
    "memoryBytes": 208371712,
    "peakCpuPercent": 0.4,
    "peakMemoryBytes": 208371712
   },
   {
    "id": "ugrep:agent-pan-5853:host",
    "family": "ugrep",
    "label": "ugrep",
    "owner": {
     "label": "spawned by agent-pan-5853",
     "agentId": "agent-pan-5853"
    },
    "pidCount": 1,
    "pids": [
     3712775
    ],
    "cpuPercent": 0.2,
    "memoryBytes": 4521984,
    "peakCpuPercent": 0.2,
    "peakMemoryBytes": 4521984
   },
   {
    "id": "bun:conv-20261202-4876:host",
    "family": "bun",
    "label": "bun",
    "owner": {
     "label": "spawned by conv-20261202-4876",
     "agentId": "conv-20261202-4876"
    },
    "pidCount": 1,
    "pids": [
     4021967
    ],
    "cpuPercent": 0.1,
    "memoryBytes": 7413760,
    "peakCpuPercent": 0.1,
    "peakMemoryBytes": 7413760
   }
  ],
  "spawnGate": {
   "state": "open",
   "reason": "",
   "reasons": [],
   "admittedWorkAgentCount": 1,
   "warnings": [],
   "pressure": 12
  },
  "reclaimCandidates": [],
  "reclaimTotals": {
   "ramBytes": 0,
   "diskBytes": 0
  },
  "history": {
   "startedAt": "2026-12-02T19:24:00.579Z",
   "cpu": [
    {
     "ts": "2026-12-02T19:20:00.000Z",
     "value": 12.68
    },
    {
     "ts": "2026-12-02T19:25:00.000Z",
     "value": 13.29
    },
    {
     "ts": "2026-12-02T19:30:00.000Z",
     "value": 11.93
    },
    {
     "ts": "2026-12-02T19:35:00.000Z",
     "value": 11.87
    },
    {
     "ts": "2026-12-02T19:40:00.000Z",
     "value": 11.85
    },
    {
     "ts": "2026-12-02T19:45:00.000Z",
     "value": 11.92
    },
    {
     "ts": "2026-12-02T19:50:00.000Z",
     "value": 11.61
    },
    {
     "ts": "2026-12-02T19:55:00.000Z",
     "value": 11.35
    },
    {
     "ts": "2026-12-02T20:00:00.000Z",
     "value": 15.3
    },
    {
     "ts": "2026-12-02T20:05:00.000Z",
     "value": 24.52
    },
    {
     "ts": "2026-12-02T20:10:00.000Z",
     "value": 11.31
    },
    {
     "ts": "2026-12-02T20:15:00.000Z",
     "value": 11.22
    },
    {
     "ts": "2026-12-02T20:20:00.000Z",
     "value": 11.46
    },
    {
     "ts": "2026-12-02T20:25:00.000Z",
     "value": 11.07
    },
    {
     "ts": "2026-12-02T20:30:00.000Z",
     "value": 11.01
    },
    {
     "ts": "2026-12-02T20:35:00.000Z",
     "value": 11.08
    },
    {
     "ts": "2026-12-02T20:40:00.000Z",
     "value": 11.11
    },
    {
     "ts": "2026-12-02T20:45:00.000Z",
     "value": 11.27
    },
    {
     "ts": "2026-12-02T20:50:00.000Z",
     "value": 11.55
    },
    {
     "ts": "2026-12-02T20:55:00.000Z",
     "value": 11.13
    },
    {
     "ts": "2026-12-02T21:00:00.000Z",
     "value": 14.68
    },
    {
     "ts": "2026-12-02T21:05:00.000Z",
     "value": 27.74
    },
    {
     "ts": "2026-12-02T21:10:00.000Z",
     "value": 13.03
    },
    {
     "ts": "2026-12-02T21:15:00.000Z",
     "value": 12.93
    },
    {
     "ts": "2026-12-02T21:20:00.000Z",
     "value": 14.12
    },
    {
     "ts": "2026-12-02T21:25:00.000Z",
     "value": 16.52
    },
    {
     "ts": "2026-12-02T21:30:00.000Z",
     "value": 16.42
    },
    {
     "ts": "2026-12-02T21:35:00.000Z",
     "value": 17.63
    },
    {
     "ts": "2026-12-02T21:40:00.000Z",
     "value": 18.36
    },
    {
     "ts": "2026-12-02T21:45:00.000Z",
     "value": 28.78
    },
    {
     "ts": "2026-12-02T21:50:00.000Z",
     "value": 45.69
    },
    {
     "ts": "2026-12-02T21:55:00.000Z",
     "value": 41.5
    },
    {
     "ts": "2026-12-02T22:00:00.000Z",
     "value": 44.62
    },
    {
     "ts": "2026-12-02T22:05:00.000Z",
     "value": 59.31
    },
    {
     "ts": "2026-12-02T22:10:00.000Z",
     "value": 59.65
    },
    {
     "ts": "2026-12-02T22:15:00.000Z",
     "value": 70.87
    },
    {
     "ts": "2026-12-02T22:20:00.000Z",
     "value": 68.26
    },
    {
     "ts": "2026-12-02T22:25:00.000Z",
     "value": 52.87
    },
    {
     "ts": "2026-12-02T22:30:00.000Z",
     "value": 61.21
    },
    {
     "ts": "2026-12-02T22:35:00.000Z",
     "value": 52.13
    },
    {
     "ts": "2026-12-02T22:40:00.000Z",
     "value": 53.07
    },
    {
     "ts": "2026-12-02T22:45:00.000Z",
     "value": 53.8
    },
    {
     "ts": "2026-12-02T22:50:00.000Z",
     "value": 67.64
    },
    {
     "ts": "2026-12-02T22:55:00.000Z",
     "value": 70
    }
   ],
   "mem": [
    {
     "ts": "2026-12-02T19:20:00.000Z",
     "value": 53.61
    },
    {
     "ts": "2026-12-02T19:25:00.000Z",
     "value": 53.06
    },
    {
     "ts": "2026-12-02T19:30:00.000Z",
     "value": 52.93
    },
    {
     "ts": "2026-12-02T19:35:00.000Z",
     "value": 52.87
    },
    {
     "ts": "2026-12-02T19:40:00.000Z",
     "value": 53.12
    },
    {
     "ts": "2026-12-02T19:45:00.000Z",
     "value": 53.13
    },
    {
     "ts": "2026-12-02T19:50:00.000Z",
     "value": 53.15
    },
    {
     "ts": "2026-12-02T19:55:00.000Z",
     "value": 53.18
    },
    {
     "ts": "2026-12-02T20:00:00.000Z",
     "value": 54.38
    },
    {
     "ts": "2026-12-02T20:05:00.000Z",
     "value": 54.84
    },
    {
     "ts": "2026-12-02T20:10:00.000Z",
     "value": 52.83
    },
    {
     "ts": "2026-12-02T20:15:00.000Z",
     "value": 52.83
    },
    {
     "ts": "2026-12-02T20:20:00.000Z",
     "value": 53.06
    },
    {
     "ts": "2026-12-02T20:25:00.000Z",
     "value": 52.96
    },
    {
     "ts": "2026-12-02T20:30:00.000Z",
     "value": 52.79
    },
    {
     "ts": "2026-12-02T20:35:00.000Z",
     "value": 53.02
    },
    {
     "ts": "2026-12-02T20:40:00.000Z",
     "value": 53.42
    },
    {
     "ts": "2026-12-02T20:45:00.000Z",
     "value": 53.34
    },
    {
     "ts": "2026-12-02T20:50:00.000Z",
     "value": 53.03
    },
    {
     "ts": "2026-12-02T20:55:00.000Z",
     "value": 52.98
    },
    {
     "ts": "2026-12-02T21:00:00.000Z",
     "value": 53.95
    },
    {
     "ts": "2026-12-02T21:05:00.000Z",
     "value": 55.91
    },
    {
     "ts": "2026-12-02T21:10:00.000Z",
     "value": 53.51
    },
    {
     "ts": "2026-12-02T21:15:00.000Z",
     "value": 53.52
    },
    {
     "ts": "2026-12-02T21:20:00.000Z",
     "value": 54.26
    },
    {
     "ts": "2026-12-02T21:25:00.000Z",
     "value": 55.33
    },
    {
     "ts": "2026-12-02T21:30:00.000Z",
     "value": 55.81
    },
    {
     "ts": "2026-12-02T21:35:00.000Z",
     "value": 55.96
    },
    {
     "ts": "2026-12-02T21:40:00.000Z",
     "value": 57.84
    },
    {
     "ts": "2026-12-02T21:45:00.000Z",
     "value": 59.06
    },
    {
     "ts": "2026-12-02T21:50:00.000Z",
     "value": 60.42
    },
    {
     "ts": "2026-12-02T21:55:00.000Z",
     "value": 60.67
    },
    {
     "ts": "2026-12-02T22:00:00.000Z",
     "value": 62.29
    },
    {
     "ts": "2026-12-02T22:05:00.000Z",
     "value": 67.76
    },
    {
     "ts": "2026-12-02T22:10:00.000Z",
     "value": 67.61
    },
    {
     "ts": "2026-12-02T22:15:00.000Z",
     "value": 71.84
    },
    {
     "ts": "2026-12-02T22:20:00.000Z",
     "value": 77.35
    },
    {
     "ts": "2026-12-02T22:25:00.000Z",
     "value": 82.05
    },
    {
     "ts": "2026-12-02T22:30:00.000Z",
     "value": 81.49
    },
    {
     "ts": "2026-12-02T22:35:00.000Z",
     "value": 83.69
    },
    {
     "ts": "2026-12-02T22:40:00.000Z",
     "value": 83.45
    },
    {
     "ts": "2026-12-02T22:45:00.000Z",
     "value": 83.3
    },
    {
     "ts": "2026-12-02T22:50:00.000Z",
     "value": 88.03
    },
    {
     "ts": "2026-12-02T22:55:00.000Z",
     "value": 88.83
    }
   ],
   "cpuPsi": [
    {
     "ts": "2026-12-02T19:20:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T19:25:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T19:30:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T19:35:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T19:40:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T19:45:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T19:50:00.000Z",
     "value": 0.01
    },
    {
     "ts": "2026-12-02T19:55:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T20:00:00.000Z",
     "value": 0.1
    },
    {
     "ts": "2026-12-02T20:05:00.000Z",
     "value": 1.95
    },
    {
     "ts": "2026-12-02T20:10:00.000Z",
     "value": 0.03
    },
    {
     "ts": "2026-12-02T20:15:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T20:20:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T20:25:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T20:30:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T20:35:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T20:40:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T20:45:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T20:50:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T20:55:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T21:00:00.000Z",
     "value": 0.24
    },
    {
     "ts": "2026-12-02T21:05:00.000Z",
     "value": 2.18
    },
    {
     "ts": "2026-12-02T21:10:00.000Z",
     "value": 0.11
    },
    {
     "ts": "2026-12-02T21:15:00.000Z",
     "value": 0
    },
    {
     "ts": "2026-12-02T21:20:00.000Z",
     "value": 0.02
    },
    {
     "ts": "2026-12-02T21:25:00.000Z",
     "value": 0.01
    },
    {
     "ts": "2026-12-02T21:30:00.000Z",
     "value": 0.03
    },
    {
     "ts": "2026-12-02T21:35:00.000Z",
     "value": 0.01
    },
    {
     "ts": "2026-12-02T21:40:00.000Z",
     "value": 0.02
    },
    {
     "ts": "2026-12-02T21:45:00.000Z",
     "value": 0.5
    },
    {
     "ts": "2026-12-02T21:50:00.000Z",
     "value": 19.63
    },
    {
     "ts": "2026-12-02T21:55:00.000Z",
     "value": 29.77
    },
    {
     "ts": "2026-12-02T22:00:00.000Z",
     "value": 23.75
    },
    {
     "ts": "2026-12-02T22:05:00.000Z",
     "value": 26.59
    },
    {
     "ts": "2026-12-02T22:10:00.000Z",
     "value": 22.75
    },
    {
     "ts": "2026-12-02T22:15:00.000Z",
     "value": 28.94
    },
    {
     "ts": "2026-12-02T22:20:00.000Z",
     "value": 27.97
    },
    {
     "ts": "2026-12-02T22:25:00.000Z",
     "value": 27.14
    },
    {
     "ts": "2026-12-02T22:30:00.000Z",
     "value": 24.73
    },
    {
     "ts": "2026-12-02T22:35:00.000Z",
     "value": 26.49
    },
    {
     "ts": "2026-12-02T22:40:00.000Z",
     "value": 26.29
    },
    {
     "ts": "2026-12-02T22:45:00.000Z",
     "value": 34.47
    },
    {
     "ts": "2026-12-02T22:50:00.000Z",
     "value": 25.4
    },
    {
     "ts": "2026-12-02T22:55:00.000Z",
     "value": 25.12
    }
   ],
   "annotations": [
    {
     "ts": "2026-12-02T03:47:57.092Z",
     "label": "CPU 89% spike - java (agent-min-1200), java (agent-min-1161), bash x10 (conv-20261126-c493)",
     "targetKind": "host-process",
     "targetId": "agent-min-1200"
    },
    {
     "ts": "2026-12-02T03:57:27.808Z",
     "label": "CPU 84% spike - java x2 (agent-min-1199-review), bash x55, node (conv-20261126-c493)",
     "targetKind": "host-process",
     "targetId": "agent-min-1199-review"
    },
    {
     "ts": "2026-12-02T04:10:18.590Z",
     "label": "Load 37.1 spike - python3 x2 (conv-20261126-c493), bash x53, node (conv-20261126-c493)",
     "targetKind": "host-process",
     "targetId": "conv-20261126-c493"
    },
    {
     "ts": "2026-12-02T04:39:07.907Z",
     "label": "CPU 81% spike - java (agent-min-1145), bash x5 (conv-20261201-c5d0), bash x58",
     "targetKind": "host-process",
     "targetId": "agent-min-1145"
    },
    {
     "ts": "2026-12-02T05:02:14.462Z",
     "label": "CPU 83% spike - node x2 (conv-20261202-92ae), node x2 (agent-pan-5455), node x2 (agent-pan-5813-review)",
     "targetKind": "host-process",
     "targetId": "conv-20261202-92ae"
    },
    {
     "ts": "2026-12-02T05:09:14.821Z",
     "label": "CPU 83% spike - node x2 (conv-20261202-92ae), node x2 (agent-pan-5825), node x2 (agent-pan-5455)",
     "targetKind": "host-process",
     "targetId": "conv-20261202-92ae"
    },
    {
     "ts": "2026-12-02T05:48:16.252Z",
     "label": "CPU 82% spike - java x2 (agent-min-1161-review), bash x2 (agent-pan-5801), node x2 (agent-pan-5455)",
     "targetKind": "host-process",
     "targetId": "agent-min-1161-review"
    },
    {
     "ts": "2026-12-02T05:55:47.461Z",
     "label": "CPU 82% spike - java (agent-min-1199), node x3 (conv-flywheel), claude.exe (agent-pan-5455)",
     "targetKind": "host-process",
     "targetId": "agent-min-1199"
    },
    {
     "ts": "2026-12-02T22:16:43.014Z",
     "label": "CPU 83% spike - bash x3 (conv-20261202-b27a), node x2 (conv-20261129-999d), node x2 (planning-pan-5853)",
     "targetKind": "host-process",
     "targetId": "conv-20261202-b27a"
    },
    {
     "ts": "2026-12-02T22:21:13.918Z",
     "label": "CPU 81% spike - node x2 (agent-pan-5853), node x2 (conv-20261202-e482), node x2 (conv-20261129-999d)",
     "targetKind": "host-process",
     "targetId": "agent-pan-5853"
    },
    {
     "ts": "2026-12-02T22:45:20.231Z",
     "label": "CPU 89% spike - du (conv-20261202-8601), node x2 (conv-20261129-999d), node x2 (agent-pan-5799)",
     "targetKind": "host-process",
     "targetId": "conv-20261202-8601"
    }
   ]
  }
 },
 "overlay": {
  "disk": {
   "usedBytes": {
    "value": 826853531648,
    "source": "measured",
    "note": "df -B1 / at 2026-12-02T22:55:32Z"
   },
   "freeBytes": {
    "value": 20525002752,
    "source": "measured",
    "note": "df -B1 / at 2026-12-02T22:55:32Z"
   },
   "totalBytes": {
    "value": 892806041600,
    "source": "measured",
    "note": "df -B1 / at 2026-12-02T22:55:32Z"
   },
   "usedPercent": {
    "value": 98,
    "source": "measured",
    "note": "df Use% = used ÷ (used + available); root-reserved blocks excluded"
   },
   "growthBytesPerDay": {
    "value": 9200000000,
    "source": "sample",
    "note": "not derivable from two df reads"
   }
  },
  "docker": {
   "images": {
    "total": {
     "value": 399,
     "source": "measured"
    },
    "active": {
     "value": 75,
     "source": "measured"
    },
    "sizeBytes": {
     "value": 7117000000,
     "source": "measured"
    },
    "reclaimableBytes": {
     "value": 5823000000,
     "source": "measured"
    },
    "danglingCount": {
     "value": 0,
     "source": "measured",
     "note": "docker images -f dangling=true at 2026-12-02T23:19:00Z"
    }
   },
   "containers": {
    "total": {
     "value": 91,
     "source": "measured"
    },
    "running": {
     "value": 41,
     "source": "measured"
    }
   },
   "volumes": {
    "total": {
     "value": 51,
     "source": "measured"
    },
    "sizeBytes": {
     "value": 15740000000,
     "source": "measured"
    },
    "reclaimableBytes": {
     "value": 3798000000,
     "source": "measured"
    },
    "anonymousUnused": {
     "count": {
      "value": 7,
      "source": "sample"
     },
     "bytes": {
      "value": 1930000000,
      "source": "sample",
      "note": "measured 0 later; sample so the prune action has a target"
     }
    },
    "namedUnused": {
     "count": {
      "value": 30,
      "source": "measured"
     },
     "bytes": {
      "value": 4090834965,
      "source": "measured"
     }
    }
   },
   "buildCache": {
    "sizeBytes": {
     "value": 1809000000,
     "source": "measured"
    },
    "reclaimableBytes": {
     "value": 8188000,
     "source": "measured"
    },
    "entries": {
     "value": 51,
     "source": "measured"
    }
   },
   "containersByStack": [
    {
     "value": {
      "project": "overdeck-feature-pan-5842",
      "running": 3,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "overdeck-feature-pan-5857",
      "running": 3,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "overdeck-feature-pan-5856",
      "running": 3,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "overdeck-feature-pan-5430",
      "running": 3,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "overdeck-feature-pan-5852",
      "running": 3,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "overdeck-feature-pan-5448",
      "running": 3,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "overdeck-feature-pan-5836",
      "running": 3,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "overdeck-feature-pan-5853",
      "running": 3,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "myn-feature-min-1198",
      "running": 5,
      "total": 7
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "overdeck-feature-pan-5799",
      "running": 1,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "overdeck-feature-pan-5834",
      "running": 2,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "myn-feature-min-1204",
      "running": 3,
      "total": 7
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "myn-feature-min-1161",
      "running": 3,
      "total": 7
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "overdeck-feature-pan-5455",
      "running": 3,
      "total": 5
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "myn-feature-min-1203",
      "running": 0,
      "total": 7
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "myn-feature-min-1201",
      "running": 5,
      "total": 7
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "open-design",
      "running": 1,
      "total": 1
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    {
     "value": {
      "project": "traefik",
      "running": 1,
      "total": 1
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    }
   ],
   "lastKnown": {
    "value": true,
    "source": "sample",
    "note": "collector failing; values are the last successful read"
   }
  },
  "collectors": {
   "disk": {
    "ok": {
     "value": true,
     "source": "measured"
    }
   },
   "docker": {
    "ok": {
     "value": false,
     "source": "sample"
    },
    "error": {
     "value": "docker: permission denied",
     "source": "sample"
    }
   },
   "processes": {
    "ok": {
     "value": true,
     "source": "measured"
    }
   },
   "fly": {
    "ok": {
     "value": true,
     "source": "sample"
    }
   }
  },
  "paid": {
   "priceSource": {
    "value": "Fly shared-cpu-2x 2 GB = $13.39/month (quoted in #5840); $/h = monthly ÷ 730. Sprite figures are sample.",
    "source": "sample"
   },
   "machines": [
    {
     "value": {
      "provider": "fly",
      "id": "d8e7f1a2b3c4d5",
      "name": "overdeck-remote-pan-5455",
      "app": "overdeck-remote",
      "state": "started",
      "size": "shared-cpu-2x",
      "memoryMb": 2048,
      "region": "iad",
      "createdAt": "2026-12-01T09:14:00Z",
      "owner": {
       "kind": "issue",
       "id": "PAN-5455"
      },
      "usdPerHour": 0.0183,
      "usdMonthToDate": 0.84
     },
     "source": "sample",
     "note": "owner has a live agent"
    },
    {
     "value": {
      "provider": "fly",
      "id": "e9f0a1b2c3d4e5",
      "name": "overdeck-remote-pan-5815",
      "app": "overdeck-remote",
      "state": "started",
      "size": "shared-cpu-2x",
      "memoryMb": 2048,
      "region": "ord",
      "createdAt": "2026-11-30T16:40:00Z",
      "owner": {
       "kind": "issue",
       "id": "PAN-5815"
      },
      "usdPerHour": 0.0183,
      "usdMonthToDate": 0.84
     },
     "source": "sample",
     "note": "owner has no live agent: idle paid machine"
    }
   ],
   "sprites": [
    {
     "value": {
      "provider": "sprite",
      "id": "spr_7Kq2mX9a",
      "name": "dfai-sandbox",
      "state": "stopped",
      "size": "2 vCPU · 4 GB",
      "region": "iad",
      "createdAt": "2026-11-26T12:00:00Z",
      "owner": {
       "kind": "conversation",
       "id": "conv-20261126-c493"
      },
      "usdPerHour": 0,
      "usdMonthToDate": 1.87
     },
     "source": "sample"
    }
   ]
  },
  "issues": [
   {
    "issueId": {
     "value": "MIN-1161",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Recurring task drifts one day after a DST change",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1161",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3487449088,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "myn-feature-min-1161",
      "running": 3,
      "total": 7,
      "containers": [
       {
        "name": "myn-feature-min-1161-dev-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1161-api-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1161-fe-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1161-init-fe-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1161-test-unit-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1161-postgres-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1161-redis-1",
        "state": "running"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5687",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Security audit: find every way to read Overdeck data, reach an agent, or run commands without authorization",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/hoff-pan-5687",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3363258368,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "MIN-1162",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Habit streak resets when a check-in lands after midnight",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1162",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3470338393,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "MIN-1147",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Calendar sync duplicates all-day events",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1147",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3473470533,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "MIN-1198",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Grocery list sharing drops items added offline",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1198",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3431403520,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "myn-feature-min-1198",
      "running": 5,
      "total": 7,
      "containers": [
       {
        "name": "myn-feature-min-1198-api-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1198-dev-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1198-fe-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1198-test-unit-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1198-postgres-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1198-init-fe-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1198-redis-1",
        "state": "running"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "MIN-1199",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Daily debrief misses tasks completed on mobile",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1199",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3406951988,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "MIN-1200",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Timer keeps running after the task is archived",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1200",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3457870999,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5805",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "New conversations sit on 'Starting…' for a long time; /api/conversations takes 9-20 s",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/hoff-pan-5805",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3044634624,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "MIN-1203",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Batch update accepts another user’s task ids",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1203",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3467915264,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "myn-feature-min-1203",
      "running": 0,
      "total": 7,
      "containers": [
       {
        "name": "myn-feature-min-1203-api-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1203-dev-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1203-fe-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1203-postgres-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1203-test-unit-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1203-init-fe-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1203-redis-1",
        "state": "exited"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "MIN-1202",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Planner suggests tasks that are already done",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1202",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3416281438,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5455",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Overdeck Anywhere: open overdeck.ai sign-up to the public (free accounts without an invite)",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5455",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3212312576,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5455",
      "running": 3,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5455-frontend-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5455-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5455-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5455-dev-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5455-init-perms-1",
        "state": "exited"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": "d8e7f1a2b3c4d5",
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "MIN-1145",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Kaia memory shows stale preferences after an edit",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1145",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3404303768,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "MIN-1201",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Snoozed tasks reappear before their snooze ends",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1201",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3467739136,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "myn-feature-min-1201",
      "running": 5,
      "total": 7,
      "containers": [
       {
        "name": "myn-feature-min-1201-dev-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1201-api-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1201-fe-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1201-init-fe-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1201-test-unit-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1201-postgres-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1201-redis-1",
        "state": "running"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "MIN-1204",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Recurring task drifts one day after a DST change",
     "source": "sample",
     "note": "Linear title not copied (private tracker)"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1204",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 2348711936,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "myn-feature-min-1204",
      "running": 3,
      "total": 7,
      "containers": [
       {
        "name": "myn-feature-min-1204-api-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1204-fe-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1204-dev-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1204-init-fe-1",
        "state": "exited"
       },
       {
        "name": "myn-feature-min-1204-postgres-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1204-redis-1",
        "state": "running"
       },
       {
        "name": "myn-feature-min-1204-test-unit-1",
        "state": "exited"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5799",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Connector: connect from the fixed prompt with no pairing string (sign in, request machine approval, finish)",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5799",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3216990208,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5799",
      "running": 1,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5799-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5799-frontend-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5799-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5799-init-perms-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5799-dev-1",
        "state": "exited"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5834",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Idle-stop reclaims a workspace stack in the middle of that issue's merge run",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": true,
     "source": "sample",
     "note": "merge run in progress; drives the refusal state"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5834",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3224350720,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5834",
      "running": 2,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5834-frontend-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5834-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5834-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5834-dev-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5834-init-perms-1",
        "state": "exited"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5815",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Polyrepo merge door asks the work agent to git rebase, but the agent git guard refuses every rebase",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/hoff-pan-5815",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3027484672,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": "e9f0a1b2c3d4e5",
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5851",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Follow-up PRs on an issue whose first PR merged are never reviewed (dispatch skipped as 'PR is merged')",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/hoff-pan-5851",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3046408192,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5853",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Flywheel cleanup: close-out archives the issue's pan handoff successor conversations and worktrees; add pan conversations archive",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5853",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3217756160,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5853",
      "running": 3,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5853-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5853-frontend-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5853-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5853-init-perms-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5853-dev-1",
        "state": "running"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5856",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Usage-limit dialog blocks every agent and nothing resumes them after the limit resets",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5856",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3173081088,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5856",
      "running": 3,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5856-frontend-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5856-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5856-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5856-dev-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5856-init-perms-1",
        "state": "exited"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5852",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Edit from here and Fork from here: rewind or branch a conversation at a message",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5852",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3177177088,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5852",
      "running": 3,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5852-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5852-frontend-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5852-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5852-init-perms-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5852-dev-1",
        "state": "running"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5430",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Markdown Preview prints raw HTML blocks (README logo <div>/<picture>) as text",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5430",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3172970496,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 1612000000,
     "source": "sample",
     "note": "no .venv on this host at capture time"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5430",
      "running": 3,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5430-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5430-frontend-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5430-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5430-dev-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5430-init-perms-1",
        "state": "exited"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5849",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Palette: tell conversations you started from ones agents started",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5849",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 2981879808,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5850",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Conversation search hides the operator's own request behind agent traffic",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5850",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 2981806080,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": null,
     "source": "measured"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5448",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Left column: add a Files item that opens the Files dock (Ctrl+Shift+E has no always-visible button)",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5448",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3172904960,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5448",
      "running": 3,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5448-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5448-frontend-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5448-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5448-init-perms-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5448-dev-1",
        "state": "running"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5836",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Flaky main CI: bare-host idle pid-net budget at 30 and the PAN-5803 e2e resume waits on runner pressure",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5836",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3209076736,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 1418000000,
     "source": "sample",
     "note": "no .venv on this host at capture time"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5836",
      "running": 3,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5836-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5836-frontend-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5836-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5836-dev-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5836-init-perms-1",
        "state": "exited"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5857",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "Resources page: clickable mockup of the new layout for operator approval",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5857",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3173392384,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5857",
      "running": 3,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5857-frontend-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5857-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5857-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5857-dev-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5857-init-perms-1",
        "state": "exited"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   },
   {
    "issueId": {
     "value": "PAN-5842",
     "source": "measured",
     "note": "from the capture"
    },
    "title": {
     "value": "After a reboot Herdr restores every old pane as a bare shell; nothing closes them and the dashboard counts each as a work agent",
     "source": "measured",
     "note": "GitHub issue title"
    },
    "state": {
     "value": "open",
     "source": "measured",
     "note": "tracker state"
    },
    "mergeRunning": {
     "value": false,
     "source": "sample"
    },
    "workspacePath": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5842",
     "source": "measured"
    },
    "workspaceBytes": {
     "value": 3404803151,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "venvBytes": {
     "value": 0,
     "source": "measured"
    },
    "stack": {
     "value": {
      "project": "overdeck-feature-pan-5842",
      "running": 3,
      "total": 5,
      "containers": [
       {
        "name": "overdeck-feature-pan-5842-server-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5842-frontend-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5842-init-1",
        "state": "exited"
       },
       {
        "name": "overdeck-feature-pan-5842-dev-1",
        "state": "running"
       },
       {
        "name": "overdeck-feature-pan-5842-init-perms-1",
        "state": "exited"
       }
      ]
     },
     "source": "measured",
     "note": "docker ps -a at 2026-12-02T23:19:00Z"
    },
    "flyMachineId": {
     "value": null,
     "source": "sample"
    }
   }
  ],
  "diskBreakdown": [
   {
    "kind": {
     "value": "protected",
     "source": "measured"
    },
    "label": {
     "value": "Harness transcripts (~/.claude/projects)",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/.claude/projects",
     "source": "measured"
    },
    "bytes": {
     "value": 55896367104,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T22:56:41.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": true,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "overdeck",
     "source": "measured"
    },
    "label": {
     "value": "Overdeck scratch (~/.overdeck/tmp)",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/.overdeck/tmp",
     "source": "measured"
    },
    "bytes": {
     "value": 16487567360,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:26:06.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "protected",
     "source": "measured"
    },
    "label": {
     "value": "restic cache",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/.cache/restic",
     "source": "measured"
    },
    "bytes": {
     "value": 6481575936,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-10-10T21:18:54.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": true,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "docker",
     "source": "measured"
    },
    "label": {
     "value": "Docker images (unused)",
     "source": "measured"
    },
    "path": {
     "value": "docker images",
     "source": "measured"
    },
    "bytes": {
     "value": 5823000000,
     "source": "measured",
     "note": "docker system df at 2026-12-02T22:55:32Z: 399 images, 5.823GB reclaimable"
    },
    "count": {
     "value": 324,
     "source": "measured"
    },
    "newestChange": {
     "value": "2026-11-29T00:00:00Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-docker-images",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "cache",
     "source": "measured"
    },
    "label": {
     "value": "bun cache",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/.bun/install/cache",
     "source": "measured"
    },
    "bytes": {
     "value": 4978061312,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:12:09.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-cache-bun",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "overdeck",
     "source": "measured"
    },
    "label": {
     "value": "Overdeck deployments",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/.overdeck/deployments",
     "source": "measured"
    },
    "bytes": {
     "value": 4386254848,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-07-26T21:19:52.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "docker",
     "source": "measured"
    },
    "label": {
     "value": "Docker named volumes (no container)",
     "source": "measured"
    },
    "path": {
     "value": "docker volumes (named, unused)",
     "source": "measured"
    },
    "bytes": {
     "value": 4090834965,
     "source": "measured",
     "note": "docker system df -v at 2026-12-02T23:19:00Z: 30 named volumes with 0 links"
    },
    "count": {
     "value": 30,
     "source": "measured"
    },
    "newestChange": {
     "value": "2026-11-20T00:00:00Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1161 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1161",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1161",
     "source": "measured"
    },
    "bytes": {
     "value": 3487449088,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T06:30:00.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1147 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1147",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1147",
     "source": "measured"
    },
    "bytes": {
     "value": 3473470533,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "newestChange": {
     "value": "2026-12-01T18:00:00Z",
     "source": "sample",
     "note": "not a git checkout at the root"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1162 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1162",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1162",
     "source": "measured"
    },
    "bytes": {
     "value": 3470338393,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "newestChange": {
     "value": "2026-12-01T18:00:00Z",
     "source": "sample",
     "note": "not a git checkout at the root"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1203 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1203",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1203",
     "source": "measured"
    },
    "bytes": {
     "value": 3467915264,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T22:18:00.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1201 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1201",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1201",
     "source": "measured"
    },
    "bytes": {
     "value": 3467739136,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T22:25:00.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1200 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1200",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1200",
     "source": "measured"
    },
    "bytes": {
     "value": 3457870999,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "newestChange": {
     "value": "2026-12-01T18:00:00Z",
     "source": "sample",
     "note": "not a git checkout at the root"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1198 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1198",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1198",
     "source": "measured"
    },
    "bytes": {
     "value": 3431403520,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T22:24:00.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1202 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1202",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1202",
     "source": "measured"
    },
    "bytes": {
     "value": 3416281438,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "newestChange": {
     "value": "2026-12-01T18:00:00Z",
     "source": "sample",
     "note": "not a git checkout at the root"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1199 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1199",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1199",
     "source": "measured"
    },
    "bytes": {
     "value": 3406951988,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "newestChange": {
     "value": "2026-12-01T18:00:00Z",
     "source": "sample",
     "note": "not a git checkout at the root"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5842 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5842",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5842",
     "source": "measured"
    },
    "bytes": {
     "value": 3404803151,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "newestChange": {
     "value": "2026-12-01T18:00:00Z",
     "source": "sample",
     "note": "not a git checkout at the root"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1145 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1145",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1145",
     "source": "measured"
    },
    "bytes": {
     "value": 3404303768,
     "source": "sample",
     "note": "du timed out or path missing"
    },
    "newestChange": {
     "value": "2026-12-01T18:00:00Z",
     "source": "sample",
     "note": "not a git checkout at the root"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5687 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/hoff-pan-5687",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5687",
     "source": "measured"
    },
    "bytes": {
     "value": 3363258368,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:02:22.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5834 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5834",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5834",
     "source": "measured"
    },
    "bytes": {
     "value": 3224350720,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T22:57:22.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-workspace",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5853 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5853",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5853",
     "source": "measured"
    },
    "bytes": {
     "value": 3217756160,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T22:30:04.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5799 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5799",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5799",
     "source": "measured"
    },
    "bytes": {
     "value": 3216990208,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:01:27.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5455 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5455",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5455",
     "source": "measured"
    },
    "bytes": {
     "value": 3212312576,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:00:41.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5836 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5836",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5836",
     "source": "measured"
    },
    "bytes": {
     "value": 3209076736,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:24:53.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5852 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5852",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5852",
     "source": "measured"
    },
    "bytes": {
     "value": 3177177088,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:09:03.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5857 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5857",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5857",
     "source": "measured"
    },
    "bytes": {
     "value": 3173392384,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:18:04.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5856 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5856",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5856",
     "source": "measured"
    },
    "bytes": {
     "value": 3173081088,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:13:35.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5430 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5430",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5430",
     "source": "measured"
    },
    "bytes": {
     "value": 3172970496,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:08:55.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5448 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5448",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5448",
     "source": "measured"
    },
    "bytes": {
     "value": 3172904960,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:02:16.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5851 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/hoff-pan-5851",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5851",
     "source": "measured"
    },
    "bytes": {
     "value": 3046408192,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T22:13:17.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5805 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/hoff-pan-5805",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5805",
     "source": "measured"
    },
    "bytes": {
     "value": 3044634624,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T04:08:28.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5680 worktree",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/hoff-pan-5680",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5680",
     "source": "measured"
    },
    "bytes": {
     "value": 3041247232,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-11-30T03:26:07.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": true,
     "source": "measured",
     "note": "CLOSED 2026-12-01"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-workspace",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5498 worktree",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/hoff-pan-5498",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5498",
     "source": "measured"
    },
    "bytes": {
     "value": 3038765056,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-11-17T13:27:03.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": true,
     "source": "measured",
     "note": "CLOSED 2026-11-18"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-workspace",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5516 worktree",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/hoff-pan-5516",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5516",
     "source": "measured"
    },
    "bytes": {
     "value": 3036364800,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-11-18T15:27:13.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": true,
     "source": "measured",
     "note": "CLOSED 2026-11-18"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-workspace",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5519 worktree",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/hoff-pan-5519",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5519",
     "source": "measured"
    },
    "bytes": {
     "value": 3032678400,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-11-18T16:17:57.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": true,
     "source": "measured",
     "note": "CLOSED 2026-11-18"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-workspace",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5522 worktree",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/hoff-pan-5522",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5522",
     "source": "measured"
    },
    "bytes": {
     "value": 3031154688,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-11-18T16:01:45.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": true,
     "source": "measured",
     "note": "CLOSED 2026-11-18"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-workspace",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5815 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/hoff-pan-5815",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5815",
     "source": "measured"
    },
    "bytes": {
     "value": 3027484672,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T22:37:55.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5520 worktree",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/hoff-pan-5520",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5520",
     "source": "measured"
    },
    "bytes": {
     "value": 3021582336,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-11-18T16:15:38.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": true,
     "source": "measured",
     "note": "CLOSED 2026-11-18"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-workspace",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5849 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5849",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5849",
     "source": "measured"
    },
    "bytes": {
     "value": 2981879808,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:22:50.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5850 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5850",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5850",
     "source": "measured"
    },
    "bytes": {
     "value": 2981806080,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T22:37:21.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "workspace",
     "source": "measured"
    },
    "label": {
     "value": "MIN-1204 workspace",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/myn/workspaces/feature-min-1204",
     "source": "measured"
    },
    "issueId": {
     "value": "MIN-1204",
     "source": "measured"
    },
    "bytes": {
     "value": 2348711936,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T07:00:00.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "cache",
     "source": "measured"
    },
    "label": {
     "value": "uv cache",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/.cache/uv",
     "source": "measured"
    },
    "bytes": {
     "value": 2154057728,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-11-30T22:37:26.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-cache-uv",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "docker",
     "source": "measured"
    },
    "label": {
     "value": "Docker anonymous volumes",
     "source": "measured"
    },
    "path": {
     "value": "docker volumes (anonymous, unused)",
     "source": "measured"
    },
    "bytes": {
     "value": 1930000000,
     "source": "sample",
     "note": "measured 0 unused anonymous volumes later; sample so the action has a target"
    },
    "count": {
     "value": 7,
     "source": "sample"
    },
    "newestChange": {
     "value": "2026-11-25T00:00:00Z",
     "source": "sample"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-docker-volumes",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "docker",
     "source": "measured"
    },
    "label": {
     "value": "Docker build cache",
     "source": "measured"
    },
    "path": {
     "value": "docker builder",
     "source": "measured"
    },
    "bytes": {
     "value": 1809000000,
     "source": "measured",
     "note": "docker system df at 2026-12-02T22:55:32Z"
    },
    "count": {
     "value": 51,
     "source": "measured"
    },
    "newestChange": {
     "value": "2026-11-24T00:00:00Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-docker-build-cache",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "venv",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5430 .venv",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5430/.venv",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5430",
     "source": "measured"
    },
    "bytes": {
     "value": 1612000000,
     "source": "sample",
     "note": "no .venv on this host at capture time"
    },
    "newestChange": {
     "value": "2026-11-27T16:20:00Z",
     "source": "sample"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-venv",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "venv",
     "source": "measured"
    },
    "label": {
     "value": "PAN-5836 .venv",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5836/.venv",
     "source": "measured"
    },
    "issueId": {
     "value": "PAN-5836",
     "source": "measured"
    },
    "bytes": {
     "value": 1418000000,
     "source": "sample",
     "note": "no .venv on this host at capture time"
    },
    "newestChange": {
     "value": "2026-11-27T16:20:00Z",
     "source": "sample"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-venv",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "cache",
     "source": "measured"
    },
    "label": {
     "value": "Playwright browsers",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/.cache/ms-playwright",
     "source": "measured"
    },
    "bytes": {
     "value": 1334558720,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-11-15T07:18:24.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "overdeck",
     "source": "measured"
    },
    "label": {
     "value": "Overdeck logs",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/.overdeck/logs",
     "source": "measured"
    },
    "bytes": {
     "value": 846368768,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:25:15.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "cache",
     "source": "measured"
    },
    "label": {
     "value": "npm cache",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/.npm",
     "source": "measured"
    },
    "bytes": {
     "value": 661663744,
     "source": "measured",
     "note": "du -s -B1 at 2026-12-02T23:19:00Z"
    },
    "newestChange": {
     "value": "2026-12-02T23:22:03.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": "reclaim-cache-npm",
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "overdeck",
     "source": "measured"
    },
    "label": {
     "value": "Overdeck database (overdeck.db)",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/.overdeck/overdeck.db",
     "source": "measured"
    },
    "bytes": {
     "value": 628297728,
     "source": "measured"
    },
    "newestChange": {
     "value": "2026-12-02T23:24:44.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": false,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   },
   {
    "kind": {
     "value": "protected",
     "source": "measured"
    },
    "label": {
     "value": "Planning artifacts (.pan/)",
     "source": "measured"
    },
    "path": {
     "value": "/home/eltmon/Projects/overdeck/.pan",
     "source": "measured"
    },
    "bytes": {
     "value": 75075584,
     "source": "measured"
    },
    "newestChange": {
     "value": "2026-11-14T02:32:43.000Z",
     "source": "measured"
    },
    "closedIssue": {
     "value": false,
     "source": "measured"
    },
    "protected": {
     "value": true,
     "source": "measured"
    },
    "actionId": {
     "value": null,
     "source": "measured"
    }
   }
  ],
  "agentStats": {
   "w8G:p1": {
    "value": {
     "memoryBytes": 4345692,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w8W:p2": {
    "value": {
     "memoryBytes": 4402632,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w8Z:p2": {
    "value": {
     "memoryBytes": 3084935,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "wDS:p2": {
    "value": {
     "memoryBytes": 3921725,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w18E:p2": {
    "value": {
     "memoryBytes": 6511868,
     "cpuPercent": 0,
     "processCount": 3
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1HG:p2": {
    "value": {
     "memoryBytes": 3461360,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1K3:p2": {
    "value": {
     "memoryBytes": 5652222,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1KP:p2": {
    "value": {
     "memoryBytes": 5401028,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1K0:p2": {
    "value": {
     "memoryBytes": 6932743,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1MD:p1": {
    "value": {
     "memoryBytes": 6182690,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1XR:p2": {
    "value": {
     "memoryBytes": 6360462,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1YA:p2": {
    "value": {
     "memoryBytes": 6499386,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1YF:p2": {
    "value": {
     "memoryBytes": 6669407,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1YJ:p2": {
    "value": {
     "memoryBytes": 3182171,
     "cpuPercent": 0,
     "processCount": 3
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1YM:p2": {
    "value": {
     "memoryBytes": 4944538,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1YP:p2": {
    "value": {
     "memoryBytes": 6541055,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1YQ:p2": {
    "value": {
     "memoryBytes": 6327823,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1YS:p2": {
    "value": {
     "memoryBytes": 3018148,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1YX:p2": {
    "value": {
     "memoryBytes": 5418823,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1Z8:p2": {
    "value": {
     "memoryBytes": 6622793,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1Z9:p2": {
    "value": {
     "memoryBytes": 3871978,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w1ZC:p2": {
    "value": {
     "memoryBytes": 3520509,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w211:p2": {
    "value": {
     "memoryBytes": 3375863,
     "cpuPercent": 0,
     "processCount": 3
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w219:p2": {
    "value": {
     "memoryBytes": 3676522,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w27R:p3": {
    "value": {
     "memoryBytes": 3165994,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w28D:p2": {
    "value": {
     "memoryBytes": 3030347,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w28F:p2": {
    "value": {
     "memoryBytes": 4698409,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w28H:p2": {
    "value": {
     "memoryBytes": 4041937,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w28K:p2": {
    "value": {
     "memoryBytes": 4216650,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2BY:p2": {
    "value": {
     "memoryBytes": 3932257,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2CE:p2": {
    "value": {
     "memoryBytes": 6167761,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2CS:p2": {
    "value": {
     "memoryBytes": 3933856,
     "cpuPercent": 0,
     "processCount": 3
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2F7:p8": {
    "value": {
     "memoryBytes": 455556576,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2F7:pA": {
    "value": {
     "memoryBytes": 325197732,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2F8:p4": {
    "value": {
     "memoryBytes": 1258201566,
     "cpuPercent": 17.16,
     "processCount": 11
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2F9:p6": {
    "value": {
     "memoryBytes": 255775040,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2F9:p7": {
    "value": {
     "memoryBytes": 558769134,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pF": {
    "value": {
     "memoryBytes": 1325718987,
     "cpuPercent": 3.43,
     "processCount": 8
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pG": {
    "value": {
     "memoryBytes": 1996857023,
     "cpuPercent": 8.88,
     "processCount": 11
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pH": {
    "value": {
     "memoryBytes": 288690305,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pJ": {
    "value": {
     "memoryBytes": 1069358176,
     "cpuPercent": 0.25,
     "processCount": 3
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pK": {
    "value": {
     "memoryBytes": 511533105,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pM": {
    "value": {
     "memoryBytes": 502950430,
     "cpuPercent": 0.64,
     "processCount": 5
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pN": {
    "value": {
     "memoryBytes": 983313894,
     "cpuPercent": 0.16,
     "processCount": 6
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pP": {
    "value": {
     "memoryBytes": 1069828010,
     "cpuPercent": 0.76,
     "processCount": 5
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pQ": {
    "value": {
     "memoryBytes": 530377954,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pS": {
    "value": {
     "memoryBytes": 1163140881,
     "cpuPercent": 22.46,
     "processCount": 14
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pT": {
    "value": {
     "memoryBytes": 485098505,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pV": {
    "value": {
     "memoryBytes": 266437292,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FA:pW": {
    "value": {
     "memoryBytes": 517765485,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FB:p2": {
    "value": {
     "memoryBytes": 4219896,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FC:p2": {
    "value": {
     "memoryBytes": 3411296,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FP:p5": {
    "value": {
     "memoryBytes": 592098419,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FP:p7": {
    "value": {
     "memoryBytes": 563287961,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FV:p2": {
    "value": {
     "memoryBytes": 3245339,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2FV:p4": {
    "value": {
     "memoryBytes": 4054029,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2G7:p2": {
    "value": {
     "memoryBytes": 5154707,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2G0:p2": {
    "value": {
     "memoryBytes": 6498631,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2H4:p2": {
    "value": {
     "memoryBytes": 4702120,
     "cpuPercent": 0,
     "processCount": 3
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2HE:p2": {
    "value": {
     "memoryBytes": 3406868,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2HJ:p2": {
    "value": {
     "memoryBytes": 4885550,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2HR:p2": {
    "value": {
     "memoryBytes": 5174585,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2HV:p2": {
    "value": {
     "memoryBytes": 3899942,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2H0:p2": {
    "value": {
     "memoryBytes": 6893549,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2J4:p2": {
    "value": {
     "memoryBytes": 3081871,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2JC:p2": {
    "value": {
     "memoryBytes": 3724747,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2JJ:p2": {
    "value": {
     "memoryBytes": 6845211,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2JT:p2": {
    "value": {
     "memoryBytes": 5801853,
     "cpuPercent": 0,
     "processCount": 3
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2J0:p2": {
    "value": {
     "memoryBytes": 5306316,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2KK:p3": {
    "value": {
     "memoryBytes": 286216116,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2KM:p3": {
    "value": {
     "memoryBytes": 367211972,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2KM:p9": {
    "value": {
     "memoryBytes": 293868953,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2KN:p3": {
    "value": {
     "memoryBytes": 456189935,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2KN:p8": {
    "value": {
     "memoryBytes": 288020480,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2KR:p1": {
    "value": {
     "memoryBytes": 6978400,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2KS:p1": {
    "value": {
     "memoryBytes": 3515718,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2KY:p2": {
    "value": {
     "memoryBytes": 463097428,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2M5:p2": {
    "value": {
     "memoryBytes": 331473702,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2M5:p5": {
    "value": {
     "memoryBytes": 485802178,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2ME:p2": {
    "value": {
     "memoryBytes": 370839214,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2ME:p4": {
    "value": {
     "memoryBytes": 401408005,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MG:p3": {
    "value": {
     "memoryBytes": 318513584,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MG:p4": {
    "value": {
     "memoryBytes": 384730731,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MG:p5": {
    "value": {
     "memoryBytes": 1055838037,
     "cpuPercent": 1.57,
     "processCount": 4
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MH:p2": {
    "value": {
     "memoryBytes": 471470648,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MH:p3": {
    "value": {
     "memoryBytes": 343546659,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MN:p4": {
    "value": {
     "memoryBytes": 554238564,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MN:p5": {
    "value": {
     "memoryBytes": 493740684,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MS:p2": {
    "value": {
     "memoryBytes": 443429285,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MS:p3": {
    "value": {
     "memoryBytes": 594606477,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MV:p3": {
    "value": {
     "memoryBytes": 469709969,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MW:p5": {
    "value": {
     "memoryBytes": 492040920,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2MX:p2": {
    "value": {
     "memoryBytes": 568058014,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2N2:p2": {
    "value": {
     "memoryBytes": 929852676,
     "cpuPercent": 1.67,
     "processCount": 5
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2N3:p5": {
    "value": {
     "memoryBytes": 531509781,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2N5:p2": {
    "value": {
     "memoryBytes": 1166956139,
     "cpuPercent": 2.78,
     "processCount": 7
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2N5:p4": {
    "value": {
     "memoryBytes": 629862225,
     "cpuPercent": 0.33,
     "processCount": 5
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2N6:p2": {
    "value": {
     "memoryBytes": 1743855345,
     "cpuPercent": 1.54,
     "processCount": 4
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2N7:p2": {
    "value": {
     "memoryBytes": 1493063337,
     "cpuPercent": 2.71,
     "processCount": 11
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2N8:p1": {
    "value": {
     "memoryBytes": 4375854,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2N8:p2": {
    "value": {
     "memoryBytes": 1756867576,
     "cpuPercent": 12.68,
     "processCount": 14
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2N9:p1": {
    "value": {
     "memoryBytes": 3734756,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2N9:p2": {
    "value": {
     "memoryBytes": 1326243606,
     "cpuPercent": 9.05,
     "processCount": 14
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2NA:p1": {
    "value": {
     "memoryBytes": 3169167,
     "cpuPercent": 0,
     "processCount": 3
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2NA:p2": {
    "value": {
     "memoryBytes": 1405121759,
     "cpuPercent": 18.16,
     "processCount": 15
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2NB:p1": {
    "value": {
     "memoryBytes": 6704187,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2NB:p2": {
    "value": {
     "memoryBytes": 1784102678,
     "cpuPercent": 30.91,
     "processCount": 10
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2NC:p1": {
    "value": {
     "memoryBytes": 4231714,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2NC:p2": {
    "value": {
     "memoryBytes": 501736903,
     "cpuPercent": 0,
     "processCount": 2
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2ND:p1": {
    "value": {
     "memoryBytes": 4142084,
     "cpuPercent": 0,
     "processCount": 1
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   },
   "w2ND:p2": {
    "value": {
     "memoryBytes": 1996203661,
     "cpuPercent": 18.84,
     "processCount": 14
    },
    "source": "sample",
    "note": "per-agent stats are 0 in the capture (#5843)"
   }
  },
  "unownedProcesses": [
   {
    "value": {
     "id": "vite:orphan:feature-pan-5590",
     "family": "node",
     "label": "vite (dev server)",
     "cwd": "/home/eltmon/Projects/overdeck/workspaces/feature-pan-5590/src/dashboard/frontend",
     "pidCount": 4,
     "pids": [
      1184402,
      1184417,
      1184418,
      1184431
     ],
     "cpuPercent": 96.2,
     "memoryBytes": 1287000000,
     "peakCpuPercent": 99.1,
     "peakMemoryBytes": 1402000000,
     "startedAt": "2026-11-30T14:02:11Z",
     "note": "workspace was reaped; its dev server kept running"
    },
    "source": "sample",
    "note": "the capture has no unowned process"
   },
   {
    "value": {
     "id": "chrome-headless-shell:orphan",
     "family": "chromium",
     "label": "chrome-headless-shell (Playwright)",
     "cwd": "/home/eltmon/Projects/overdeck",
     "pidCount": 9,
     "pids": [
      2291004,
      2291011,
      2291012,
      2291015,
      2291020,
      2291031,
      2291040,
      2291052,
      2291060
     ],
     "cpuPercent": 3.4,
     "memoryBytes": 612000000,
     "peakCpuPercent": 41,
     "peakMemoryBytes": 698000000,
     "startedAt": "2026-12-01T21:40:52Z"
    },
    "source": "sample",
    "note": "the capture has no unowned process"
   },
   {
    "value": {
     "id": "python3:orphan:http.server",
     "family": "python",
     "label": "python3 -m http.server 8765",
     "cwd": "/home/eltmon/Projects/dfai",
     "pidCount": 1,
     "pids": [
      3301877
     ],
     "cpuPercent": 0,
     "memoryBytes": 24100000,
     "peakCpuPercent": 0.3,
     "peakMemoryBytes": 24100000,
     "startedAt": "2026-11-28T09:12:40Z"
    },
    "source": "sample",
    "note": "the capture has no unowned process"
   }
  ],
  "linkedMachines": [
   {
    "value": {
     "id": "mach_4f2a",
     "name": "mac-rig",
     "os": "macOS 16",
     "online": true,
     "lastSeen": "2026-12-02T22:54:10Z",
     "dashboardUrl": "https://mac-rig.overdeck.localhost/resources"
    },
    "source": "sample"
   },
   {
    "value": {
     "id": "mach_9c1e",
     "name": "travel-laptop",
     "os": "Ubuntu 26.04",
     "online": false,
     "lastSeen": "2026-11-29T18:03:00Z",
     "dashboardUrl": "https://travel-laptop.overdeck.localhost/resources"
    },
    "source": "sample"
   }
  ],
  "history24h": {
   "swapUsedPercent": {
    "value": [
     {
      "ts": "2026-12-02T19:20:00.000Z",
      "value": 96.6
     },
     {
      "ts": "2026-12-02T19:25:00.000Z",
      "value": 98.4
     },
     {
      "ts": "2026-12-02T19:30:00.000Z",
      "value": 96
     },
     {
      "ts": "2026-12-02T19:35:00.000Z",
      "value": 95
     },
     {
      "ts": "2026-12-02T19:40:00.000Z",
      "value": 96.6
     },
     {
      "ts": "2026-12-02T19:45:00.000Z",
      "value": 98.1
     },
     {
      "ts": "2026-12-02T19:50:00.000Z",
      "value": 97.5
     },
     {
      "ts": "2026-12-02T19:55:00.000Z",
      "value": 95.6
     },
     {
      "ts": "2026-12-02T20:00:00.000Z",
      "value": 95.6
     },
     {
      "ts": "2026-12-02T20:05:00.000Z",
      "value": 95.3
     },
     {
      "ts": "2026-12-02T20:10:00.000Z",
      "value": 96.2
     },
     {
      "ts": "2026-12-02T20:15:00.000Z",
      "value": 97.2
     },
     {
      "ts": "2026-12-02T20:20:00.000Z",
      "value": 96.7
     },
     {
      "ts": "2026-12-02T20:25:00.000Z",
      "value": 97.2
     },
     {
      "ts": "2026-12-02T20:30:00.000Z",
      "value": 96.2
     },
     {
      "ts": "2026-12-02T20:35:00.000Z",
      "value": 96.6
     },
     {
      "ts": "2026-12-02T20:40:00.000Z",
      "value": 97.6
     },
     {
      "ts": "2026-12-02T20:45:00.000Z",
      "value": 97.8
     },
     {
      "ts": "2026-12-02T20:50:00.000Z",
      "value": 96.4
     },
     {
      "ts": "2026-12-02T20:55:00.000Z",
      "value": 94.8
     },
     {
      "ts": "2026-12-02T21:00:00.000Z",
      "value": 94.7
     },
     {
      "ts": "2026-12-02T21:05:00.000Z",
      "value": 96.4
     },
     {
      "ts": "2026-12-02T21:10:00.000Z",
      "value": 96.3
     },
     {
      "ts": "2026-12-02T21:15:00.000Z",
      "value": 94.3
     },
     {
      "ts": "2026-12-02T21:20:00.000Z",
      "value": 95.7
     },
     {
      "ts": "2026-12-02T21:25:00.000Z",
      "value": 95.4
     },
     {
      "ts": "2026-12-02T21:30:00.000Z",
      "value": 93.7
     },
     {
      "ts": "2026-12-02T21:35:00.000Z",
      "value": 95.1
     },
     {
      "ts": "2026-12-02T21:40:00.000Z",
      "value": 97.1
     },
     {
      "ts": "2026-12-02T21:45:00.000Z",
      "value": 96.5
     },
     {
      "ts": "2026-12-02T21:50:00.000Z",
      "value": 96.5
     },
     {
      "ts": "2026-12-02T21:55:00.000Z",
      "value": 97.2
     },
     {
      "ts": "2026-12-02T22:00:00.000Z",
      "value": 98.9
     },
     {
      "ts": "2026-12-02T22:05:00.000Z",
      "value": 98.5
     },
     {
      "ts": "2026-12-02T22:10:00.000Z",
      "value": 96.3
     },
     {
      "ts": "2026-12-02T22:15:00.000Z",
      "value": 98.2
     },
     {
      "ts": "2026-12-02T22:20:00.000Z",
      "value": 96.8
     },
     {
      "ts": "2026-12-02T22:25:00.000Z",
      "value": 98.5
     },
     {
      "ts": "2026-12-02T22:30:00.000Z",
      "value": 97.9
     },
     {
      "ts": "2026-12-02T22:35:00.000Z",
      "value": 98.6
     },
     {
      "ts": "2026-12-02T22:40:00.000Z",
      "value": 99.5
     },
     {
      "ts": "2026-12-02T22:45:00.000Z",
      "value": 99.6
     },
     {
      "ts": "2026-12-02T22:50:00.000Z",
      "value": 99.1
     },
     {
      "ts": "2026-12-02T22:55:00.000Z",
      "value": 98.9
     }
    ],
    "source": "sample"
   },
   "diskUsedBytes": {
    "value": [
     {
      "ts": "2026-12-02T19:20:00.000Z",
      "value": 813523531648
     },
     {
      "ts": "2026-12-02T19:25:00.000Z",
      "value": 813833531648
     },
     {
      "ts": "2026-12-02T19:30:00.000Z",
      "value": 814143531648
     },
     {
      "ts": "2026-12-02T19:35:00.000Z",
      "value": 814453531648
     },
     {
      "ts": "2026-12-02T19:40:00.000Z",
      "value": 814763531648
     },
     {
      "ts": "2026-12-02T19:45:00.000Z",
      "value": 815073531648
     },
     {
      "ts": "2026-12-02T19:50:00.000Z",
      "value": 815383531648
     },
     {
      "ts": "2026-12-02T19:55:00.000Z",
      "value": 815693531648
     },
     {
      "ts": "2026-12-02T20:00:00.000Z",
      "value": 816003531648
     },
     {
      "ts": "2026-12-02T20:05:00.000Z",
      "value": 816313531648
     },
     {
      "ts": "2026-12-02T20:10:00.000Z",
      "value": 816623531648
     },
     {
      "ts": "2026-12-02T20:15:00.000Z",
      "value": 816933531648
     },
     {
      "ts": "2026-12-02T20:20:00.000Z",
      "value": 817243531648
     },
     {
      "ts": "2026-12-02T20:25:00.000Z",
      "value": 817553531648
     },
     {
      "ts": "2026-12-02T20:30:00.000Z",
      "value": 817863531648
     },
     {
      "ts": "2026-12-02T20:35:00.000Z",
      "value": 818173531648
     },
     {
      "ts": "2026-12-02T20:40:00.000Z",
      "value": 818483531648
     },
     {
      "ts": "2026-12-02T20:45:00.000Z",
      "value": 818793531648
     },
     {
      "ts": "2026-12-02T20:50:00.000Z",
      "value": 819103531648
     },
     {
      "ts": "2026-12-02T20:55:00.000Z",
      "value": 819413531648
     },
     {
      "ts": "2026-12-02T21:00:00.000Z",
      "value": 819723531648
     },
     {
      "ts": "2026-12-02T21:05:00.000Z",
      "value": 820033531648
     },
     {
      "ts": "2026-12-02T21:10:00.000Z",
      "value": 820343531648
     },
     {
      "ts": "2026-12-02T21:15:00.000Z",
      "value": 820653531648
     },
     {
      "ts": "2026-12-02T21:20:00.000Z",
      "value": 820963531648
     },
     {
      "ts": "2026-12-02T21:25:00.000Z",
      "value": 821273531648
     },
     {
      "ts": "2026-12-02T21:30:00.000Z",
      "value": 821583531648
     },
     {
      "ts": "2026-12-02T21:35:00.000Z",
      "value": 821893531648
     },
     {
      "ts": "2026-12-02T21:40:00.000Z",
      "value": 822203531648
     },
     {
      "ts": "2026-12-02T21:45:00.000Z",
      "value": 822513531648
     },
     {
      "ts": "2026-12-02T21:50:00.000Z",
      "value": 822823531648
     },
     {
      "ts": "2026-12-02T21:55:00.000Z",
      "value": 823133531648
     },
     {
      "ts": "2026-12-02T22:00:00.000Z",
      "value": 823443531648
     },
     {
      "ts": "2026-12-02T22:05:00.000Z",
      "value": 823753531648
     },
     {
      "ts": "2026-12-02T22:10:00.000Z",
      "value": 824063531648
     },
     {
      "ts": "2026-12-02T22:15:00.000Z",
      "value": 824373531648
     },
     {
      "ts": "2026-12-02T22:20:00.000Z",
      "value": 824683531648
     },
     {
      "ts": "2026-12-02T22:25:00.000Z",
      "value": 824993531648
     },
     {
      "ts": "2026-12-02T22:30:00.000Z",
      "value": 825303531648
     },
     {
      "ts": "2026-12-02T22:35:00.000Z",
      "value": 825613531648
     },
     {
      "ts": "2026-12-02T22:40:00.000Z",
      "value": 825923531648
     },
     {
      "ts": "2026-12-02T22:45:00.000Z",
      "value": 826233531648
     },
     {
      "ts": "2026-12-02T22:50:00.000Z",
      "value": 826543531648
     },
     {
      "ts": "2026-12-02T22:55:00.000Z",
      "value": 826853531648
     }
    ],
    "source": "sample"
   },
   "runningAgents": {
    "value": [
     {
      "ts": "2026-12-02T19:20:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T19:25:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T19:30:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T19:35:00.000Z",
      "value": 19
     },
     {
      "ts": "2026-12-02T19:40:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T19:45:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T19:50:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-02T19:55:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-02T20:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-12-02T20:05:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-12-02T20:10:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-02T20:15:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-12-02T20:20:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-02T20:25:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-02T20:30:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-02T20:35:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T20:40:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T20:45:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T20:50:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T20:55:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T21:00:00.000Z",
      "value": 19
     },
     {
      "ts": "2026-12-02T21:05:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T21:10:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-02T21:15:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T21:20:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T21:25:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T21:30:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T21:35:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T21:40:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T21:45:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T21:50:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T21:55:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T22:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-02T22:05:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-02T22:10:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T22:15:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T22:20:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T22:25:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T22:30:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-02T22:35:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T22:40:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T22:45:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T22:50:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T22:55:00.000Z",
      "value": 16
     }
    ],
    "source": "sample"
   },
   "dockerContainers": {
    "value": [
     {
      "ts": "2026-12-02T19:20:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T19:25:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T19:30:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T19:35:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T19:40:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T19:45:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-12-02T19:50:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T19:55:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-12-02T20:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-12-02T20:05:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T20:10:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T20:15:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-12-02T20:20:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T20:25:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T20:30:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T20:35:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T20:40:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T20:45:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T20:50:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T20:55:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T21:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-12-02T21:05:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-12-02T21:10:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T21:15:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T21:20:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T21:25:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T21:30:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T21:35:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T21:40:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T21:45:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T21:50:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T21:55:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T22:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T22:05:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T22:10:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T22:15:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T22:20:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T22:25:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T22:30:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T22:35:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T22:40:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T22:45:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-12-02T22:50:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T22:55:00.000Z",
      "value": 42
     }
    ],
    "source": "sample"
   },
   "annotations": {
    "value": [
     {
      "ts": "2026-12-02T20:10:00Z",
      "label": "Memory spike - PAN-5455 review convoy",
      "targetKind": "issue",
      "targetId": "issue:PAN-5455"
     },
     {
      "ts": "2026-12-02T22:30:00Z",
      "label": "CPU 97% - orphaned vite (feature-pan-5590)",
      "targetKind": "process",
      "targetId": "process:vite:orphan:feature-pan-5590"
     }
    ],
    "source": "sample",
    "note": "the capture annotations name agents, not rows; these name real rows in this fixture"
   }
  },
  "history7d": {
   "resolution": {
    "value": "1h",
    "source": "sample"
   },
   "cpu": {
    "value": [
     {
      "ts": "2026-11-26T00:00:00.000Z",
      "value": 47.3
     },
     {
      "ts": "2026-11-26T01:00:00.000Z",
      "value": 50.9
     },
     {
      "ts": "2026-11-26T02:00:00.000Z",
      "value": 55.3
     },
     {
      "ts": "2026-11-26T03:00:00.000Z",
      "value": 47.7
     },
     {
      "ts": "2026-11-26T04:00:00.000Z",
      "value": 55.2
     },
     {
      "ts": "2026-11-26T05:00:00.000Z",
      "value": 41.2
     },
     {
      "ts": "2026-11-26T06:00:00.000Z",
      "value": 46.6
     },
     {
      "ts": "2026-11-26T07:00:00.000Z",
      "value": 51.7
     },
     {
      "ts": "2026-11-26T08:00:00.000Z",
      "value": 47.1
     },
     {
      "ts": "2026-11-26T09:00:00.000Z",
      "value": 46.3
     },
     {
      "ts": "2026-11-26T10:00:00.000Z",
      "value": 59.8
     },
     {
      "ts": "2026-11-26T11:00:00.000Z",
      "value": 71.3
     },
     {
      "ts": "2026-11-26T12:00:00.000Z",
      "value": 76.3
     },
     {
      "ts": "2026-11-26T13:00:00.000Z",
      "value": 61.7
     },
     {
      "ts": "2026-11-26T14:00:00.000Z",
      "value": 50.2
     },
     {
      "ts": "2026-11-26T15:00:00.000Z",
      "value": 37.5
     },
     {
      "ts": "2026-11-26T16:00:00.000Z",
      "value": 26.9
     },
     {
      "ts": "2026-11-26T17:00:00.000Z",
      "value": 28.3
     },
     {
      "ts": "2026-11-26T18:00:00.000Z",
      "value": 33.9
     },
     {
      "ts": "2026-11-26T19:00:00.000Z",
      "value": 38.9
     },
     {
      "ts": "2026-11-26T20:00:00.000Z",
      "value": 39.6
     },
     {
      "ts": "2026-11-26T21:00:00.000Z",
      "value": 44.3
     },
     {
      "ts": "2026-11-26T22:00:00.000Z",
      "value": 48.5
     },
     {
      "ts": "2026-11-26T23:00:00.000Z",
      "value": 45.5
     },
     {
      "ts": "2026-11-27T00:00:00.000Z",
      "value": 55.6
     },
     {
      "ts": "2026-11-27T01:00:00.000Z",
      "value": 55.4
     },
     {
      "ts": "2026-11-27T02:00:00.000Z",
      "value": 48.4
     },
     {
      "ts": "2026-11-27T03:00:00.000Z",
      "value": 42.7
     },
     {
      "ts": "2026-11-27T04:00:00.000Z",
      "value": 39.4
     },
     {
      "ts": "2026-11-27T05:00:00.000Z",
      "value": 31
     },
     {
      "ts": "2026-11-27T06:00:00.000Z",
      "value": 21.9
     },
     {
      "ts": "2026-11-27T07:00:00.000Z",
      "value": 33.7
     },
     {
      "ts": "2026-11-27T08:00:00.000Z",
      "value": 49.3
     },
     {
      "ts": "2026-11-27T09:00:00.000Z",
      "value": 43.8
     },
     {
      "ts": "2026-11-27T10:00:00.000Z",
      "value": 53.5
     },
     {
      "ts": "2026-11-27T11:00:00.000Z",
      "value": 54
     },
     {
      "ts": "2026-11-27T12:00:00.000Z",
      "value": 49.8
     },
     {
      "ts": "2026-11-27T13:00:00.000Z",
      "value": 42.3
     },
     {
      "ts": "2026-11-27T14:00:00.000Z",
      "value": 46.5
     },
     {
      "ts": "2026-11-27T15:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-11-27T16:00:00.000Z",
      "value": 40.2
     },
     {
      "ts": "2026-11-27T17:00:00.000Z",
      "value": 42.7
     },
     {
      "ts": "2026-11-27T18:00:00.000Z",
      "value": 30
     },
     {
      "ts": "2026-11-27T19:00:00.000Z",
      "value": 42.1
     },
     {
      "ts": "2026-11-27T20:00:00.000Z",
      "value": 38.1
     },
     {
      "ts": "2026-11-27T21:00:00.000Z",
      "value": 49.5
     },
     {
      "ts": "2026-11-27T22:00:00.000Z",
      "value": 48.3
     },
     {
      "ts": "2026-11-27T23:00:00.000Z",
      "value": 32.5
     },
     {
      "ts": "2026-11-28T00:00:00.000Z",
      "value": 33.6
     },
     {
      "ts": "2026-11-28T01:00:00.000Z",
      "value": 31.8
     },
     {
      "ts": "2026-11-28T02:00:00.000Z",
      "value": 36.2
     },
     {
      "ts": "2026-11-28T03:00:00.000Z",
      "value": 37.8
     },
     {
      "ts": "2026-11-28T04:00:00.000Z",
      "value": 35.1
     },
     {
      "ts": "2026-11-28T05:00:00.000Z",
      "value": 49
     },
     {
      "ts": "2026-11-28T06:00:00.000Z",
      "value": 62.8
     },
     {
      "ts": "2026-11-28T07:00:00.000Z",
      "value": 69.3
     },
     {
      "ts": "2026-11-28T08:00:00.000Z",
      "value": 62.3
     },
     {
      "ts": "2026-11-28T09:00:00.000Z",
      "value": 48.5
     },
     {
      "ts": "2026-11-28T10:00:00.000Z",
      "value": 52.6
     },
     {
      "ts": "2026-11-28T11:00:00.000Z",
      "value": 54.4
     },
     {
      "ts": "2026-11-28T12:00:00.000Z",
      "value": 42.9
     },
     {
      "ts": "2026-11-28T13:00:00.000Z",
      "value": 44.6
     },
     {
      "ts": "2026-11-28T14:00:00.000Z",
      "value": 55.5
     },
     {
      "ts": "2026-11-28T15:00:00.000Z",
      "value": 66.7
     },
     {
      "ts": "2026-11-28T16:00:00.000Z",
      "value": 52.4
     },
     {
      "ts": "2026-11-28T17:00:00.000Z",
      "value": 51.2
     },
     {
      "ts": "2026-11-28T18:00:00.000Z",
      "value": 63.7
     },
     {
      "ts": "2026-11-28T19:00:00.000Z",
      "value": 72.8
     },
     {
      "ts": "2026-11-28T20:00:00.000Z",
      "value": 77.8
     },
     {
      "ts": "2026-11-28T21:00:00.000Z",
      "value": 70.5
     },
     {
      "ts": "2026-11-28T22:00:00.000Z",
      "value": 70.6
     },
     {
      "ts": "2026-11-28T23:00:00.000Z",
      "value": 52.4
     },
     {
      "ts": "2026-11-29T00:00:00.000Z",
      "value": 61.6
     },
     {
      "ts": "2026-11-29T01:00:00.000Z",
      "value": 49.3
     },
     {
      "ts": "2026-11-29T02:00:00.000Z",
      "value": 47.8
     },
     {
      "ts": "2026-11-29T03:00:00.000Z",
      "value": 38.9
     },
     {
      "ts": "2026-11-29T04:00:00.000Z",
      "value": 36.8
     },
     {
      "ts": "2026-11-29T05:00:00.000Z",
      "value": 42.4
     },
     {
      "ts": "2026-11-29T06:00:00.000Z",
      "value": 30.3
     },
     {
      "ts": "2026-11-29T07:00:00.000Z",
      "value": 27.4
     },
     {
      "ts": "2026-11-29T08:00:00.000Z",
      "value": 15.4
     },
     {
      "ts": "2026-11-29T09:00:00.000Z",
      "value": 23.1
     },
     {
      "ts": "2026-11-29T10:00:00.000Z",
      "value": 38.5
     },
     {
      "ts": "2026-11-29T11:00:00.000Z",
      "value": 41.1
     },
     {
      "ts": "2026-11-29T12:00:00.000Z",
      "value": 34.7
     },
     {
      "ts": "2026-11-29T13:00:00.000Z",
      "value": 47.5
     },
     {
      "ts": "2026-11-29T14:00:00.000Z",
      "value": 40.8
     },
     {
      "ts": "2026-11-29T15:00:00.000Z",
      "value": 40.3
     },
     {
      "ts": "2026-11-29T16:00:00.000Z",
      "value": 26.3
     },
     {
      "ts": "2026-11-29T17:00:00.000Z",
      "value": 33.3
     },
     {
      "ts": "2026-11-29T18:00:00.000Z",
      "value": 21.1
     },
     {
      "ts": "2026-11-29T19:00:00.000Z",
      "value": 27.8
     },
     {
      "ts": "2026-11-29T20:00:00.000Z",
      "value": 25.2
     },
     {
      "ts": "2026-11-29T21:00:00.000Z",
      "value": 36.8
     },
     {
      "ts": "2026-11-29T22:00:00.000Z",
      "value": 50.1
     },
     {
      "ts": "2026-11-29T23:00:00.000Z",
      "value": 61
     },
     {
      "ts": "2026-11-30T00:00:00.000Z",
      "value": 45.2
     },
     {
      "ts": "2026-11-30T01:00:00.000Z",
      "value": 32.9
     },
     {
      "ts": "2026-11-30T02:00:00.000Z",
      "value": 38.8
     },
     {
      "ts": "2026-11-30T03:00:00.000Z",
      "value": 36.8
     },
     {
      "ts": "2026-11-30T04:00:00.000Z",
      "value": 30.6
     },
     {
      "ts": "2026-11-30T05:00:00.000Z",
      "value": 41.8
     },
     {
      "ts": "2026-11-30T06:00:00.000Z",
      "value": 53.4
     },
     {
      "ts": "2026-11-30T07:00:00.000Z",
      "value": 43.2
     },
     {
      "ts": "2026-11-30T08:00:00.000Z",
      "value": 29.4
     },
     {
      "ts": "2026-11-30T09:00:00.000Z",
      "value": 29
     },
     {
      "ts": "2026-11-30T10:00:00.000Z",
      "value": 38.2
     },
     {
      "ts": "2026-11-30T11:00:00.000Z",
      "value": 26.4
     },
     {
      "ts": "2026-11-30T12:00:00.000Z",
      "value": 17.3
     },
     {
      "ts": "2026-11-30T13:00:00.000Z",
      "value": 32.2
     },
     {
      "ts": "2026-11-30T14:00:00.000Z",
      "value": 39.2
     },
     {
      "ts": "2026-11-30T15:00:00.000Z",
      "value": 32.8
     },
     {
      "ts": "2026-11-30T16:00:00.000Z",
      "value": 43.5
     },
     {
      "ts": "2026-11-30T17:00:00.000Z",
      "value": 32.9
     },
     {
      "ts": "2026-11-30T18:00:00.000Z",
      "value": 28.3
     },
     {
      "ts": "2026-11-30T19:00:00.000Z",
      "value": 26
     },
     {
      "ts": "2026-11-30T20:00:00.000Z",
      "value": 42.9
     },
     {
      "ts": "2026-11-30T21:00:00.000Z",
      "value": 54.5
     },
     {
      "ts": "2026-11-30T22:00:00.000Z",
      "value": 45.9
     },
     {
      "ts": "2026-11-30T23:00:00.000Z",
      "value": 41.7
     },
     {
      "ts": "2026-12-01T00:00:00.000Z",
      "value": 56.3
     },
     {
      "ts": "2026-12-01T01:00:00.000Z",
      "value": 43.3
     },
     {
      "ts": "2026-12-01T02:00:00.000Z",
      "value": 46.7
     },
     {
      "ts": "2026-12-01T03:00:00.000Z",
      "value": 38.9
     },
     {
      "ts": "2026-12-01T04:00:00.000Z",
      "value": 41.5
     },
     {
      "ts": "2026-12-01T05:00:00.000Z",
      "value": 31.1
     },
     {
      "ts": "2026-12-01T06:00:00.000Z",
      "value": 36.2
     },
     {
      "ts": "2026-12-01T07:00:00.000Z",
      "value": 25.8
     },
     {
      "ts": "2026-12-01T08:00:00.000Z",
      "value": 38.9
     },
     {
      "ts": "2026-12-01T09:00:00.000Z",
      "value": 26
     },
     {
      "ts": "2026-12-01T10:00:00.000Z",
      "value": 23.3
     },
     {
      "ts": "2026-12-01T11:00:00.000Z",
      "value": 21.4
     },
     {
      "ts": "2026-12-01T12:00:00.000Z",
      "value": 13.7
     },
     {
      "ts": "2026-12-01T13:00:00.000Z",
      "value": 25.3
     },
     {
      "ts": "2026-12-01T14:00:00.000Z",
      "value": 26.9
     },
     {
      "ts": "2026-12-01T15:00:00.000Z",
      "value": 33
     },
     {
      "ts": "2026-12-01T16:00:00.000Z",
      "value": 46
     },
     {
      "ts": "2026-12-01T17:00:00.000Z",
      "value": 52.9
     },
     {
      "ts": "2026-12-01T18:00:00.000Z",
      "value": 49.9
     },
     {
      "ts": "2026-12-01T19:00:00.000Z",
      "value": 39.9
     },
     {
      "ts": "2026-12-01T20:00:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-01T21:00:00.000Z",
      "value": 49.8
     },
     {
      "ts": "2026-12-01T22:00:00.000Z",
      "value": 63.5
     },
     {
      "ts": "2026-12-01T23:00:00.000Z",
      "value": 55.7
     },
     {
      "ts": "2026-12-02T00:00:00.000Z",
      "value": 39.3
     },
     {
      "ts": "2026-12-02T01:00:00.000Z",
      "value": 26.8
     },
     {
      "ts": "2026-12-02T02:00:00.000Z",
      "value": 40.6
     },
     {
      "ts": "2026-12-02T03:00:00.000Z",
      "value": 47.6
     },
     {
      "ts": "2026-12-02T04:00:00.000Z",
      "value": 53.5
     },
     {
      "ts": "2026-12-02T05:00:00.000Z",
      "value": 58.4
     },
     {
      "ts": "2026-12-02T06:00:00.000Z",
      "value": 69.6
     },
     {
      "ts": "2026-12-02T07:00:00.000Z",
      "value": 70.7
     },
     {
      "ts": "2026-12-02T08:00:00.000Z",
      "value": 53.2
     },
     {
      "ts": "2026-12-02T09:00:00.000Z",
      "value": 42.4
     },
     {
      "ts": "2026-12-02T10:00:00.000Z",
      "value": 28
     },
     {
      "ts": "2026-12-02T11:00:00.000Z",
      "value": 27.5
     },
     {
      "ts": "2026-12-02T12:00:00.000Z",
      "value": 24
     },
     {
      "ts": "2026-12-02T13:00:00.000Z",
      "value": 12.5
     },
     {
      "ts": "2026-12-02T14:00:00.000Z",
      "value": 27.8
     },
     {
      "ts": "2026-12-02T15:00:00.000Z",
      "value": 39.7
     },
     {
      "ts": "2026-12-02T16:00:00.000Z",
      "value": 54.5
     },
     {
      "ts": "2026-12-02T17:00:00.000Z",
      "value": 48.8
     },
     {
      "ts": "2026-12-02T18:00:00.000Z",
      "value": 42.5
     },
     {
      "ts": "2026-12-02T19:00:00.000Z",
      "value": 43.7
     },
     {
      "ts": "2026-12-02T20:00:00.000Z",
      "value": 34.6
     },
     {
      "ts": "2026-12-02T21:00:00.000Z",
      "value": 45.1
     },
     {
      "ts": "2026-12-02T22:00:00.000Z",
      "value": 40.5
     },
     {
      "ts": "2026-12-02T23:00:00.000Z",
      "value": 44.9
     }
    ],
    "source": "sample"
   },
   "memUsedPercent": {
    "value": [
     {
      "ts": "2026-11-26T00:00:00.000Z",
      "value": 81.6
     },
     {
      "ts": "2026-11-26T01:00:00.000Z",
      "value": 77.9
     },
     {
      "ts": "2026-11-26T02:00:00.000Z",
      "value": 81.5
     },
     {
      "ts": "2026-11-26T03:00:00.000Z",
      "value": 77.9
     },
     {
      "ts": "2026-11-26T04:00:00.000Z",
      "value": 81
     },
     {
      "ts": "2026-11-26T05:00:00.000Z",
      "value": 80.2
     },
     {
      "ts": "2026-11-26T06:00:00.000Z",
      "value": 80.1
     },
     {
      "ts": "2026-11-26T07:00:00.000Z",
      "value": 78.3
     },
     {
      "ts": "2026-11-26T08:00:00.000Z",
      "value": 74.7
     },
     {
      "ts": "2026-11-26T09:00:00.000Z",
      "value": 72.3
     },
     {
      "ts": "2026-11-26T10:00:00.000Z",
      "value": 68.9
     },
     {
      "ts": "2026-11-26T11:00:00.000Z",
      "value": 70.5
     },
     {
      "ts": "2026-11-26T12:00:00.000Z",
      "value": 70.1
     },
     {
      "ts": "2026-11-26T13:00:00.000Z",
      "value": 75
     },
     {
      "ts": "2026-11-26T14:00:00.000Z",
      "value": 73.9
     },
     {
      "ts": "2026-11-26T15:00:00.000Z",
      "value": 74.7
     },
     {
      "ts": "2026-11-26T16:00:00.000Z",
      "value": 74.7
     },
     {
      "ts": "2026-11-26T17:00:00.000Z",
      "value": 71.8
     },
     {
      "ts": "2026-11-26T18:00:00.000Z",
      "value": 77.6
     },
     {
      "ts": "2026-11-26T19:00:00.000Z",
      "value": 81.6
     },
     {
      "ts": "2026-11-26T20:00:00.000Z",
      "value": 78.2
     },
     {
      "ts": "2026-11-26T21:00:00.000Z",
      "value": 82.9
     },
     {
      "ts": "2026-11-26T22:00:00.000Z",
      "value": 82.8
     },
     {
      "ts": "2026-11-26T23:00:00.000Z",
      "value": 86.2
     },
     {
      "ts": "2026-11-27T00:00:00.000Z",
      "value": 88.5
     },
     {
      "ts": "2026-11-27T01:00:00.000Z",
      "value": 89.3
     },
     {
      "ts": "2026-11-27T02:00:00.000Z",
      "value": 82.9
     },
     {
      "ts": "2026-11-27T03:00:00.000Z",
      "value": 78.3
     },
     {
      "ts": "2026-11-27T04:00:00.000Z",
      "value": 73.3
     },
     {
      "ts": "2026-11-27T05:00:00.000Z",
      "value": 72.6
     },
     {
      "ts": "2026-11-27T06:00:00.000Z",
      "value": 71.5
     },
     {
      "ts": "2026-11-27T07:00:00.000Z",
      "value": 76.9
     },
     {
      "ts": "2026-11-27T08:00:00.000Z",
      "value": 75
     },
     {
      "ts": "2026-11-27T09:00:00.000Z",
      "value": 78.1
     },
     {
      "ts": "2026-11-27T10:00:00.000Z",
      "value": 74.2
     },
     {
      "ts": "2026-11-27T11:00:00.000Z",
      "value": 70.8
     },
     {
      "ts": "2026-11-27T12:00:00.000Z",
      "value": 68.8
     },
     {
      "ts": "2026-11-27T13:00:00.000Z",
      "value": 66.8
     },
     {
      "ts": "2026-11-27T14:00:00.000Z",
      "value": 66
     },
     {
      "ts": "2026-11-27T15:00:00.000Z",
      "value": 70.5
     },
     {
      "ts": "2026-11-27T16:00:00.000Z",
      "value": 68.8
     },
     {
      "ts": "2026-11-27T17:00:00.000Z",
      "value": 70
     },
     {
      "ts": "2026-11-27T18:00:00.000Z",
      "value": 66.7
     },
     {
      "ts": "2026-11-27T19:00:00.000Z",
      "value": 65.9
     },
     {
      "ts": "2026-11-27T20:00:00.000Z",
      "value": 66.9
     },
     {
      "ts": "2026-11-27T21:00:00.000Z",
      "value": 73.1
     },
     {
      "ts": "2026-11-27T22:00:00.000Z",
      "value": 77.8
     },
     {
      "ts": "2026-11-27T23:00:00.000Z",
      "value": 77.8
     },
     {
      "ts": "2026-11-28T00:00:00.000Z",
      "value": 78.4
     },
     {
      "ts": "2026-11-28T01:00:00.000Z",
      "value": 81.4
     },
     {
      "ts": "2026-11-28T02:00:00.000Z",
      "value": 85
     },
     {
      "ts": "2026-11-28T03:00:00.000Z",
      "value": 82.5
     },
     {
      "ts": "2026-11-28T04:00:00.000Z",
      "value": 84.9
     },
     {
      "ts": "2026-11-28T05:00:00.000Z",
      "value": 88.3
     },
     {
      "ts": "2026-11-28T06:00:00.000Z",
      "value": 87.5
     },
     {
      "ts": "2026-11-28T07:00:00.000Z",
      "value": 88.6
     },
     {
      "ts": "2026-11-28T08:00:00.000Z",
      "value": 87.8
     },
     {
      "ts": "2026-11-28T09:00:00.000Z",
      "value": 82.8
     },
     {
      "ts": "2026-11-28T10:00:00.000Z",
      "value": 83.4
     },
     {
      "ts": "2026-11-28T11:00:00.000Z",
      "value": 83.3
     },
     {
      "ts": "2026-11-28T12:00:00.000Z",
      "value": 86.2
     },
     {
      "ts": "2026-11-28T13:00:00.000Z",
      "value": 84.6
     },
     {
      "ts": "2026-11-28T14:00:00.000Z",
      "value": 79.2
     },
     {
      "ts": "2026-11-28T15:00:00.000Z",
      "value": 77.2
     },
     {
      "ts": "2026-11-28T16:00:00.000Z",
      "value": 75.5
     },
     {
      "ts": "2026-11-28T17:00:00.000Z",
      "value": 72.9
     },
     {
      "ts": "2026-11-28T18:00:00.000Z",
      "value": 75.7
     },
     {
      "ts": "2026-11-28T19:00:00.000Z",
      "value": 73.6
     },
     {
      "ts": "2026-11-28T20:00:00.000Z",
      "value": 72.8
     },
     {
      "ts": "2026-11-28T21:00:00.000Z",
      "value": 71.7
     },
     {
      "ts": "2026-11-28T22:00:00.000Z",
      "value": 76
     },
     {
      "ts": "2026-11-28T23:00:00.000Z",
      "value": 75.7
     },
     {
      "ts": "2026-11-29T00:00:00.000Z",
      "value": 71.7
     },
     {
      "ts": "2026-11-29T01:00:00.000Z",
      "value": 74.2
     },
     {
      "ts": "2026-11-29T02:00:00.000Z",
      "value": 76.3
     },
     {
      "ts": "2026-11-29T03:00:00.000Z",
      "value": 75.7
     },
     {
      "ts": "2026-11-29T04:00:00.000Z",
      "value": 80.8
     },
     {
      "ts": "2026-11-29T05:00:00.000Z",
      "value": 80.8
     },
     {
      "ts": "2026-11-29T06:00:00.000Z",
      "value": 83.9
     },
     {
      "ts": "2026-11-29T07:00:00.000Z",
      "value": 83.8
     },
     {
      "ts": "2026-11-29T08:00:00.000Z",
      "value": 87.8
     },
     {
      "ts": "2026-11-29T09:00:00.000Z",
      "value": 87
     },
     {
      "ts": "2026-11-29T10:00:00.000Z",
      "value": 88.1
     },
     {
      "ts": "2026-11-29T11:00:00.000Z",
      "value": 88.6
     },
     {
      "ts": "2026-11-29T12:00:00.000Z",
      "value": 82.3
     },
     {
      "ts": "2026-11-29T13:00:00.000Z",
      "value": 78.7
     },
     {
      "ts": "2026-11-29T14:00:00.000Z",
      "value": 75.6
     },
     {
      "ts": "2026-11-29T15:00:00.000Z",
      "value": 75.1
     },
     {
      "ts": "2026-11-29T16:00:00.000Z",
      "value": 72.3
     },
     {
      "ts": "2026-11-29T17:00:00.000Z",
      "value": 75.4
     },
     {
      "ts": "2026-11-29T18:00:00.000Z",
      "value": 74.5
     },
     {
      "ts": "2026-11-29T19:00:00.000Z",
      "value": 79.8
     },
     {
      "ts": "2026-11-29T20:00:00.000Z",
      "value": 81.7
     },
     {
      "ts": "2026-11-29T21:00:00.000Z",
      "value": 76.3
     },
     {
      "ts": "2026-11-29T22:00:00.000Z",
      "value": 80.7
     },
     {
      "ts": "2026-11-29T23:00:00.000Z",
      "value": 83.3
     },
     {
      "ts": "2026-11-30T00:00:00.000Z",
      "value": 84.1
     },
     {
      "ts": "2026-11-30T01:00:00.000Z",
      "value": 87.9
     },
     {
      "ts": "2026-11-30T02:00:00.000Z",
      "value": 88.3
     },
     {
      "ts": "2026-11-30T03:00:00.000Z",
      "value": 84.1
     },
     {
      "ts": "2026-11-30T04:00:00.000Z",
      "value": 88.1
     },
     {
      "ts": "2026-11-30T05:00:00.000Z",
      "value": 90.7
     },
     {
      "ts": "2026-11-30T06:00:00.000Z",
      "value": 88.7
     },
     {
      "ts": "2026-11-30T07:00:00.000Z",
      "value": 86.2
     },
     {
      "ts": "2026-11-30T08:00:00.000Z",
      "value": 82.7
     },
     {
      "ts": "2026-11-30T09:00:00.000Z",
      "value": 77.6
     },
     {
      "ts": "2026-11-30T10:00:00.000Z",
      "value": 81.1
     },
     {
      "ts": "2026-11-30T11:00:00.000Z",
      "value": 81.8
     },
     {
      "ts": "2026-11-30T12:00:00.000Z",
      "value": 78.7
     },
     {
      "ts": "2026-11-30T13:00:00.000Z",
      "value": 78.5
     },
     {
      "ts": "2026-11-30T14:00:00.000Z",
      "value": 82.3
     },
     {
      "ts": "2026-11-30T15:00:00.000Z",
      "value": 82.6
     },
     {
      "ts": "2026-11-30T16:00:00.000Z",
      "value": 85.6
     },
     {
      "ts": "2026-11-30T17:00:00.000Z",
      "value": 88.8
     },
     {
      "ts": "2026-11-30T18:00:00.000Z",
      "value": 84.7
     },
     {
      "ts": "2026-11-30T19:00:00.000Z",
      "value": 86.9
     },
     {
      "ts": "2026-11-30T20:00:00.000Z",
      "value": 86.2
     },
     {
      "ts": "2026-11-30T21:00:00.000Z",
      "value": 81.2
     },
     {
      "ts": "2026-11-30T22:00:00.000Z",
      "value": 80.1
     },
     {
      "ts": "2026-11-30T23:00:00.000Z",
      "value": 77.1
     },
     {
      "ts": "2026-12-01T00:00:00.000Z",
      "value": 79.8
     },
     {
      "ts": "2026-12-01T01:00:00.000Z",
      "value": 77
     },
     {
      "ts": "2026-12-01T02:00:00.000Z",
      "value": 77.7
     },
     {
      "ts": "2026-12-01T03:00:00.000Z",
      "value": 80.4
     },
     {
      "ts": "2026-12-01T04:00:00.000Z",
      "value": 83.4
     },
     {
      "ts": "2026-12-01T05:00:00.000Z",
      "value": 79.2
     },
     {
      "ts": "2026-12-01T06:00:00.000Z",
      "value": 78.6
     },
     {
      "ts": "2026-12-01T07:00:00.000Z",
      "value": 82.2
     },
     {
      "ts": "2026-12-01T08:00:00.000Z",
      "value": 82.1
     },
     {
      "ts": "2026-12-01T09:00:00.000Z",
      "value": 81.8
     },
     {
      "ts": "2026-12-01T10:00:00.000Z",
      "value": 83.3
     },
     {
      "ts": "2026-12-01T11:00:00.000Z",
      "value": 84.6
     },
     {
      "ts": "2026-12-01T12:00:00.000Z",
      "value": 84.5
     },
     {
      "ts": "2026-12-01T13:00:00.000Z",
      "value": 82.9
     },
     {
      "ts": "2026-12-01T14:00:00.000Z",
      "value": 79
     },
     {
      "ts": "2026-12-01T15:00:00.000Z",
      "value": 75.8
     },
     {
      "ts": "2026-12-01T16:00:00.000Z",
      "value": 71.4
     },
     {
      "ts": "2026-12-01T17:00:00.000Z",
      "value": 73
     },
     {
      "ts": "2026-12-01T18:00:00.000Z",
      "value": 76.1
     },
     {
      "ts": "2026-12-01T19:00:00.000Z",
      "value": 72.7
     },
     {
      "ts": "2026-12-01T20:00:00.000Z",
      "value": 73.9
     },
     {
      "ts": "2026-12-01T21:00:00.000Z",
      "value": 72.8
     },
     {
      "ts": "2026-12-01T22:00:00.000Z",
      "value": 68.7
     },
     {
      "ts": "2026-12-01T23:00:00.000Z",
      "value": 74.1
     },
     {
      "ts": "2026-12-02T00:00:00.000Z",
      "value": 75.9
     },
     {
      "ts": "2026-12-02T01:00:00.000Z",
      "value": 71.4
     },
     {
      "ts": "2026-12-02T02:00:00.000Z",
      "value": 70.7
     },
     {
      "ts": "2026-12-02T03:00:00.000Z",
      "value": 68.9
     },
     {
      "ts": "2026-12-02T04:00:00.000Z",
      "value": 74.4
     },
     {
      "ts": "2026-12-02T05:00:00.000Z",
      "value": 79.1
     },
     {
      "ts": "2026-12-02T06:00:00.000Z",
      "value": 74.5
     },
     {
      "ts": "2026-12-02T07:00:00.000Z",
      "value": 79.8
     },
     {
      "ts": "2026-12-02T08:00:00.000Z",
      "value": 83.3
     },
     {
      "ts": "2026-12-02T09:00:00.000Z",
      "value": 86.5
     },
     {
      "ts": "2026-12-02T10:00:00.000Z",
      "value": 88.7
     },
     {
      "ts": "2026-12-02T11:00:00.000Z",
      "value": 83.1
     },
     {
      "ts": "2026-12-02T12:00:00.000Z",
      "value": 78.5
     },
     {
      "ts": "2026-12-02T13:00:00.000Z",
      "value": 81.9
     },
     {
      "ts": "2026-12-02T14:00:00.000Z",
      "value": 83.9
     },
     {
      "ts": "2026-12-02T15:00:00.000Z",
      "value": 81.4
     },
     {
      "ts": "2026-12-02T16:00:00.000Z",
      "value": 77.9
     },
     {
      "ts": "2026-12-02T17:00:00.000Z",
      "value": 75.3
     },
     {
      "ts": "2026-12-02T18:00:00.000Z",
      "value": 73.6
     },
     {
      "ts": "2026-12-02T19:00:00.000Z",
      "value": 70.5
     },
     {
      "ts": "2026-12-02T20:00:00.000Z",
      "value": 72.9
     },
     {
      "ts": "2026-12-02T21:00:00.000Z",
      "value": 73
     },
     {
      "ts": "2026-12-02T22:00:00.000Z",
      "value": 69.5
     },
     {
      "ts": "2026-12-02T23:00:00.000Z",
      "value": 72.3
     }
    ],
    "source": "sample"
   },
   "swapUsedPercent": {
    "value": [
     {
      "ts": "2026-11-26T00:00:00.000Z",
      "value": 66.5
     },
     {
      "ts": "2026-11-26T01:00:00.000Z",
      "value": 75.2
     },
     {
      "ts": "2026-11-26T02:00:00.000Z",
      "value": 65.9
     },
     {
      "ts": "2026-11-26T03:00:00.000Z",
      "value": 69.4
     },
     {
      "ts": "2026-11-26T04:00:00.000Z",
      "value": 63.5
     },
     {
      "ts": "2026-11-26T05:00:00.000Z",
      "value": 72.1
     },
     {
      "ts": "2026-11-26T06:00:00.000Z",
      "value": 71.1
     },
     {
      "ts": "2026-11-26T07:00:00.000Z",
      "value": 66
     },
     {
      "ts": "2026-11-26T08:00:00.000Z",
      "value": 59.5
     },
     {
      "ts": "2026-11-26T09:00:00.000Z",
      "value": 67
     },
     {
      "ts": "2026-11-26T10:00:00.000Z",
      "value": 59
     },
     {
      "ts": "2026-11-26T11:00:00.000Z",
      "value": 53.3
     },
     {
      "ts": "2026-11-26T12:00:00.000Z",
      "value": 64.2
     },
     {
      "ts": "2026-11-26T13:00:00.000Z",
      "value": 73.5
     },
     {
      "ts": "2026-11-26T14:00:00.000Z",
      "value": 73.3
     },
     {
      "ts": "2026-11-26T15:00:00.000Z",
      "value": 82.7
     },
     {
      "ts": "2026-11-26T16:00:00.000Z",
      "value": 79.1
     },
     {
      "ts": "2026-11-26T17:00:00.000Z",
      "value": 70.6
     },
     {
      "ts": "2026-11-26T18:00:00.000Z",
      "value": 62.4
     },
     {
      "ts": "2026-11-26T19:00:00.000Z",
      "value": 73
     },
     {
      "ts": "2026-11-26T20:00:00.000Z",
      "value": 82
     },
     {
      "ts": "2026-11-26T21:00:00.000Z",
      "value": 77.4
     },
     {
      "ts": "2026-11-26T22:00:00.000Z",
      "value": 68
     },
     {
      "ts": "2026-11-26T23:00:00.000Z",
      "value": 60.4
     },
     {
      "ts": "2026-11-27T00:00:00.000Z",
      "value": 56.2
     },
     {
      "ts": "2026-11-27T01:00:00.000Z",
      "value": 57.5
     },
     {
      "ts": "2026-11-27T02:00:00.000Z",
      "value": 50
     },
     {
      "ts": "2026-11-27T03:00:00.000Z",
      "value": 60.8
     },
     {
      "ts": "2026-11-27T04:00:00.000Z",
      "value": 56.6
     },
     {
      "ts": "2026-11-27T05:00:00.000Z",
      "value": 62
     },
     {
      "ts": "2026-11-27T06:00:00.000Z",
      "value": 69.7
     },
     {
      "ts": "2026-11-27T07:00:00.000Z",
      "value": 78.8
     },
     {
      "ts": "2026-11-27T08:00:00.000Z",
      "value": 81.6
     },
     {
      "ts": "2026-11-27T09:00:00.000Z",
      "value": 85
     },
     {
      "ts": "2026-11-27T10:00:00.000Z",
      "value": 78.7
     },
     {
      "ts": "2026-11-27T11:00:00.000Z",
      "value": 75.9
     },
     {
      "ts": "2026-11-27T12:00:00.000Z",
      "value": 78
     },
     {
      "ts": "2026-11-27T13:00:00.000Z",
      "value": 84.8
     },
     {
      "ts": "2026-11-27T14:00:00.000Z",
      "value": 80.4
     },
     {
      "ts": "2026-11-27T15:00:00.000Z",
      "value": 73.5
     },
     {
      "ts": "2026-11-27T16:00:00.000Z",
      "value": 73.2
     },
     {
      "ts": "2026-11-27T17:00:00.000Z",
      "value": 78
     },
     {
      "ts": "2026-11-27T18:00:00.000Z",
      "value": 84.5
     },
     {
      "ts": "2026-11-27T19:00:00.000Z",
      "value": 83.6
     },
     {
      "ts": "2026-11-27T20:00:00.000Z",
      "value": 81
     },
     {
      "ts": "2026-11-27T21:00:00.000Z",
      "value": 75.3
     },
     {
      "ts": "2026-11-27T22:00:00.000Z",
      "value": 71
     },
     {
      "ts": "2026-11-27T23:00:00.000Z",
      "value": 67.1
     },
     {
      "ts": "2026-11-28T00:00:00.000Z",
      "value": 60.2
     },
     {
      "ts": "2026-11-28T01:00:00.000Z",
      "value": 69.8
     },
     {
      "ts": "2026-11-28T02:00:00.000Z",
      "value": 66.9
     },
     {
      "ts": "2026-11-28T03:00:00.000Z",
      "value": 75.1
     },
     {
      "ts": "2026-11-28T04:00:00.000Z",
      "value": 71.1
     },
     {
      "ts": "2026-11-28T05:00:00.000Z",
      "value": 67.1
     },
     {
      "ts": "2026-11-28T06:00:00.000Z",
      "value": 77.4
     },
     {
      "ts": "2026-11-28T07:00:00.000Z",
      "value": 70.1
     },
     {
      "ts": "2026-11-28T08:00:00.000Z",
      "value": 60.7
     },
     {
      "ts": "2026-11-28T09:00:00.000Z",
      "value": 70.1
     },
     {
      "ts": "2026-11-28T10:00:00.000Z",
      "value": 77.8
     },
     {
      "ts": "2026-11-28T11:00:00.000Z",
      "value": 75.6
     },
     {
      "ts": "2026-11-28T12:00:00.000Z",
      "value": 67.2
     },
     {
      "ts": "2026-11-28T13:00:00.000Z",
      "value": 71.2
     },
     {
      "ts": "2026-11-28T14:00:00.000Z",
      "value": 78.7
     },
     {
      "ts": "2026-11-28T15:00:00.000Z",
      "value": 75.9
     },
     {
      "ts": "2026-11-28T16:00:00.000Z",
      "value": 81.8
     },
     {
      "ts": "2026-11-28T17:00:00.000Z",
      "value": 89.9
     },
     {
      "ts": "2026-11-28T18:00:00.000Z",
      "value": 87
     },
     {
      "ts": "2026-11-28T19:00:00.000Z",
      "value": 85.9
     },
     {
      "ts": "2026-11-28T20:00:00.000Z",
      "value": 87.7
     },
     {
      "ts": "2026-11-28T21:00:00.000Z",
      "value": 79.2
     },
     {
      "ts": "2026-11-28T22:00:00.000Z",
      "value": 70.4
     },
     {
      "ts": "2026-11-28T23:00:00.000Z",
      "value": 68.6
     },
     {
      "ts": "2026-11-29T00:00:00.000Z",
      "value": 77.8
     },
     {
      "ts": "2026-11-29T01:00:00.000Z",
      "value": 81
     },
     {
      "ts": "2026-11-29T02:00:00.000Z",
      "value": 75.7
     },
     {
      "ts": "2026-11-29T03:00:00.000Z",
      "value": 80.7
     },
     {
      "ts": "2026-11-29T04:00:00.000Z",
      "value": 74.7
     },
     {
      "ts": "2026-11-29T05:00:00.000Z",
      "value": 64
     },
     {
      "ts": "2026-11-29T06:00:00.000Z",
      "value": 62.6
     },
     {
      "ts": "2026-11-29T07:00:00.000Z",
      "value": 57.1
     },
     {
      "ts": "2026-11-29T08:00:00.000Z",
      "value": 57.5
     },
     {
      "ts": "2026-11-29T09:00:00.000Z",
      "value": 57
     },
     {
      "ts": "2026-11-29T10:00:00.000Z",
      "value": 53.7
     },
     {
      "ts": "2026-11-29T11:00:00.000Z",
      "value": 59.4
     },
     {
      "ts": "2026-11-29T12:00:00.000Z",
      "value": 70.2
     },
     {
      "ts": "2026-11-29T13:00:00.000Z",
      "value": 75.4
     },
     {
      "ts": "2026-11-29T14:00:00.000Z",
      "value": 79
     },
     {
      "ts": "2026-11-29T15:00:00.000Z",
      "value": 83.2
     },
     {
      "ts": "2026-11-29T16:00:00.000Z",
      "value": 80.3
     },
     {
      "ts": "2026-11-29T17:00:00.000Z",
      "value": 83.2
     },
     {
      "ts": "2026-11-29T18:00:00.000Z",
      "value": 87.1
     },
     {
      "ts": "2026-11-29T19:00:00.000Z",
      "value": 83.4
     },
     {
      "ts": "2026-11-29T20:00:00.000Z",
      "value": 71.8
     },
     {
      "ts": "2026-11-29T21:00:00.000Z",
      "value": 81.4
     },
     {
      "ts": "2026-11-29T22:00:00.000Z",
      "value": 74.5
     },
     {
      "ts": "2026-11-29T23:00:00.000Z",
      "value": 70.9
     },
     {
      "ts": "2026-11-30T00:00:00.000Z",
      "value": 66
     },
     {
      "ts": "2026-11-30T01:00:00.000Z",
      "value": 59.8
     },
     {
      "ts": "2026-11-30T02:00:00.000Z",
      "value": 64.1
     },
     {
      "ts": "2026-11-30T03:00:00.000Z",
      "value": 63.9
     },
     {
      "ts": "2026-11-30T04:00:00.000Z",
      "value": 70.6
     },
     {
      "ts": "2026-11-30T05:00:00.000Z",
      "value": 75.7
     },
     {
      "ts": "2026-11-30T06:00:00.000Z",
      "value": 71.3
     },
     {
      "ts": "2026-11-30T07:00:00.000Z",
      "value": 79.3
     },
     {
      "ts": "2026-11-30T08:00:00.000Z",
      "value": 72
     },
     {
      "ts": "2026-11-30T09:00:00.000Z",
      "value": 71.7
     },
     {
      "ts": "2026-11-30T10:00:00.000Z",
      "value": 61.5
     },
     {
      "ts": "2026-11-30T11:00:00.000Z",
      "value": 54.4
     },
     {
      "ts": "2026-11-30T12:00:00.000Z",
      "value": 47.7
     },
     {
      "ts": "2026-11-30T13:00:00.000Z",
      "value": 47.5
     },
     {
      "ts": "2026-11-30T14:00:00.000Z",
      "value": 49.7
     },
     {
      "ts": "2026-11-30T15:00:00.000Z",
      "value": 48
     },
     {
      "ts": "2026-11-30T16:00:00.000Z",
      "value": 60.7
     },
     {
      "ts": "2026-11-30T17:00:00.000Z",
      "value": 65
     },
     {
      "ts": "2026-11-30T18:00:00.000Z",
      "value": 67.2
     },
     {
      "ts": "2026-11-30T19:00:00.000Z",
      "value": 65.1
     },
     {
      "ts": "2026-11-30T20:00:00.000Z",
      "value": 59.4
     },
     {
      "ts": "2026-11-30T21:00:00.000Z",
      "value": 65.7
     },
     {
      "ts": "2026-11-30T22:00:00.000Z",
      "value": 67.5
     },
     {
      "ts": "2026-11-30T23:00:00.000Z",
      "value": 58
     },
     {
      "ts": "2026-12-01T00:00:00.000Z",
      "value": 51.5
     },
     {
      "ts": "2026-12-01T01:00:00.000Z",
      "value": 58.2
     },
     {
      "ts": "2026-12-01T02:00:00.000Z",
      "value": 64.8
     },
     {
      "ts": "2026-12-01T03:00:00.000Z",
      "value": 71.7
     },
     {
      "ts": "2026-12-01T04:00:00.000Z",
      "value": 61.9
     },
     {
      "ts": "2026-12-01T05:00:00.000Z",
      "value": 71.9
     },
     {
      "ts": "2026-12-01T06:00:00.000Z",
      "value": 64.7
     },
     {
      "ts": "2026-12-01T07:00:00.000Z",
      "value": 62.9
     },
     {
      "ts": "2026-12-01T08:00:00.000Z",
      "value": 56
     },
     {
      "ts": "2026-12-01T09:00:00.000Z",
      "value": 52.4
     },
     {
      "ts": "2026-12-01T10:00:00.000Z",
      "value": 45.2
     },
     {
      "ts": "2026-12-01T11:00:00.000Z",
      "value": 43.2
     },
     {
      "ts": "2026-12-01T12:00:00.000Z",
      "value": 53.1
     },
     {
      "ts": "2026-12-01T13:00:00.000Z",
      "value": 51.6
     },
     {
      "ts": "2026-12-01T14:00:00.000Z",
      "value": 50.2
     },
     {
      "ts": "2026-12-01T15:00:00.000Z",
      "value": 48.4
     },
     {
      "ts": "2026-12-01T16:00:00.000Z",
      "value": 46.8
     },
     {
      "ts": "2026-12-01T17:00:00.000Z",
      "value": 57.4
     },
     {
      "ts": "2026-12-01T18:00:00.000Z",
      "value": 67.6
     },
     {
      "ts": "2026-12-01T19:00:00.000Z",
      "value": 59.1
     },
     {
      "ts": "2026-12-01T20:00:00.000Z",
      "value": 64.6
     },
     {
      "ts": "2026-12-01T21:00:00.000Z",
      "value": 65
     },
     {
      "ts": "2026-12-01T22:00:00.000Z",
      "value": 61.5
     },
     {
      "ts": "2026-12-01T23:00:00.000Z",
      "value": 53
     },
     {
      "ts": "2026-12-02T00:00:00.000Z",
      "value": 65.4
     },
     {
      "ts": "2026-12-02T01:00:00.000Z",
      "value": 70
     },
     {
      "ts": "2026-12-02T02:00:00.000Z",
      "value": 71.8
     },
     {
      "ts": "2026-12-02T03:00:00.000Z",
      "value": 72.9
     },
     {
      "ts": "2026-12-02T04:00:00.000Z",
      "value": 71.2
     },
     {
      "ts": "2026-12-02T05:00:00.000Z",
      "value": 75.4
     },
     {
      "ts": "2026-12-02T06:00:00.000Z",
      "value": 84.4
     },
     {
      "ts": "2026-12-02T07:00:00.000Z",
      "value": 75.9
     },
     {
      "ts": "2026-12-02T08:00:00.000Z",
      "value": 78.1
     },
     {
      "ts": "2026-12-02T09:00:00.000Z",
      "value": 71.3
     },
     {
      "ts": "2026-12-02T10:00:00.000Z",
      "value": 66.4
     },
     {
      "ts": "2026-12-02T11:00:00.000Z",
      "value": 57.5
     },
     {
      "ts": "2026-12-02T12:00:00.000Z",
      "value": 64.6
     },
     {
      "ts": "2026-12-02T13:00:00.000Z",
      "value": 61.7
     },
     {
      "ts": "2026-12-02T14:00:00.000Z",
      "value": 71.1
     },
     {
      "ts": "2026-12-02T15:00:00.000Z",
      "value": 66.5
     },
     {
      "ts": "2026-12-02T16:00:00.000Z",
      "value": 61.4
     },
     {
      "ts": "2026-12-02T17:00:00.000Z",
      "value": 57.2
     },
     {
      "ts": "2026-12-02T18:00:00.000Z",
      "value": 52.6
     },
     {
      "ts": "2026-12-02T19:00:00.000Z",
      "value": 48.4
     },
     {
      "ts": "2026-12-02T20:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-12-02T21:00:00.000Z",
      "value": 40.5
     },
     {
      "ts": "2026-12-02T22:00:00.000Z",
      "value": 39.7
     },
     {
      "ts": "2026-12-02T23:00:00.000Z",
      "value": 35.2
     }
    ],
    "source": "sample"
   },
   "diskUsedBytes": {
    "value": [
     {
      "ts": "2026-11-26T00:00:00.000Z",
      "value": 699850743771
     },
     {
      "ts": "2026-11-26T01:00:00.000Z",
      "value": 700204795753
     },
     {
      "ts": "2026-11-26T02:00:00.000Z",
      "value": 701986986529
     },
     {
      "ts": "2026-11-26T03:00:00.000Z",
      "value": 701285151945
     },
     {
      "ts": "2026-11-26T04:00:00.000Z",
      "value": 703790556863
     },
     {
      "ts": "2026-11-26T05:00:00.000Z",
      "value": 703240100679
     },
     {
      "ts": "2026-11-26T06:00:00.000Z",
      "value": 703569855961
     },
     {
      "ts": "2026-11-26T07:00:00.000Z",
      "value": 705445619107
     },
     {
      "ts": "2026-11-26T08:00:00.000Z",
      "value": 706330841585
     },
     {
      "ts": "2026-11-26T09:00:00.000Z",
      "value": 706879112203
     },
     {
      "ts": "2026-11-26T10:00:00.000Z",
      "value": 707863849039
     },
     {
      "ts": "2026-11-26T11:00:00.000Z",
      "value": 709280825407
     },
     {
      "ts": "2026-11-26T12:00:00.000Z",
      "value": 708270895189
     },
     {
      "ts": "2026-11-26T13:00:00.000Z",
      "value": 709757444065
     },
     {
      "ts": "2026-11-26T14:00:00.000Z",
      "value": 710328201072
     },
     {
      "ts": "2026-11-26T15:00:00.000Z",
      "value": 712029976063
     },
     {
      "ts": "2026-11-26T16:00:00.000Z",
      "value": 712296982376
     },
     {
      "ts": "2026-11-26T17:00:00.000Z",
      "value": 712713265423
     },
     {
      "ts": "2026-11-26T18:00:00.000Z",
      "value": 714158524910
     },
     {
      "ts": "2026-11-26T19:00:00.000Z",
      "value": 714363778904
     },
     {
      "ts": "2026-11-26T20:00:00.000Z",
      "value": 714978746643
     },
     {
      "ts": "2026-11-26T21:00:00.000Z",
      "value": 715416575100
     },
     {
      "ts": "2026-11-26T22:00:00.000Z",
      "value": 717429034353
     },
     {
      "ts": "2026-11-26T23:00:00.000Z",
      "value": 717077440477
     },
     {
      "ts": "2026-11-27T00:00:00.000Z",
      "value": 717615527761
     },
     {
      "ts": "2026-11-27T01:00:00.000Z",
      "value": 719899460899
     },
     {
      "ts": "2026-11-27T02:00:00.000Z",
      "value": 719804047786
     },
     {
      "ts": "2026-11-27T03:00:00.000Z",
      "value": 720058318733
     },
     {
      "ts": "2026-11-27T04:00:00.000Z",
      "value": 721036642108
     },
     {
      "ts": "2026-11-27T05:00:00.000Z",
      "value": 721815586517
     },
     {
      "ts": "2026-11-27T06:00:00.000Z",
      "value": 722663004741
     },
     {
      "ts": "2026-11-27T07:00:00.000Z",
      "value": 723259225151
     },
     {
      "ts": "2026-11-27T08:00:00.000Z",
      "value": 723556914981
     },
     {
      "ts": "2026-11-27T09:00:00.000Z",
      "value": 725256178053
     },
     {
      "ts": "2026-11-27T10:00:00.000Z",
      "value": 725114833124
     },
     {
      "ts": "2026-11-27T11:00:00.000Z",
      "value": 726071032268
     },
     {
      "ts": "2026-11-27T12:00:00.000Z",
      "value": 726810231167
     },
     {
      "ts": "2026-11-27T13:00:00.000Z",
      "value": 727866740161
     },
     {
      "ts": "2026-11-27T14:00:00.000Z",
      "value": 727964273124
     },
     {
      "ts": "2026-11-27T15:00:00.000Z",
      "value": 728981294756
     },
     {
      "ts": "2026-11-27T16:00:00.000Z",
      "value": 731228562693
     },
     {
      "ts": "2026-11-27T17:00:00.000Z",
      "value": 730662155525
     },
     {
      "ts": "2026-11-27T18:00:00.000Z",
      "value": 732620341113
     },
     {
      "ts": "2026-11-27T19:00:00.000Z",
      "value": 733592938628
     },
     {
      "ts": "2026-11-27T20:00:00.000Z",
      "value": 733913779857
     },
     {
      "ts": "2026-11-27T21:00:00.000Z",
      "value": 733923654594
     },
     {
      "ts": "2026-11-27T22:00:00.000Z",
      "value": 735659275485
     },
     {
      "ts": "2026-11-27T23:00:00.000Z",
      "value": 736200445998
     },
     {
      "ts": "2026-11-28T00:00:00.000Z",
      "value": 736761369014
     },
     {
      "ts": "2026-11-28T01:00:00.000Z",
      "value": 736893283546
     },
     {
      "ts": "2026-11-28T02:00:00.000Z",
      "value": 738821867084
     },
     {
      "ts": "2026-11-28T03:00:00.000Z",
      "value": 739474091064
     },
     {
      "ts": "2026-11-28T04:00:00.000Z",
      "value": 739655466960
     },
     {
      "ts": "2026-11-28T05:00:00.000Z",
      "value": 739619870505
     },
     {
      "ts": "2026-11-28T06:00:00.000Z",
      "value": 740430381593
     },
     {
      "ts": "2026-11-28T07:00:00.000Z",
      "value": 741315461191
     },
     {
      "ts": "2026-11-28T08:00:00.000Z",
      "value": 741843767115
     },
     {
      "ts": "2026-11-28T09:00:00.000Z",
      "value": 743559822960
     },
     {
      "ts": "2026-11-28T10:00:00.000Z",
      "value": 743754505773
     },
     {
      "ts": "2026-11-28T11:00:00.000Z",
      "value": 744124044473
     },
     {
      "ts": "2026-11-28T12:00:00.000Z",
      "value": 746458056957
     },
     {
      "ts": "2026-11-28T13:00:00.000Z",
      "value": 745805667525
     },
     {
      "ts": "2026-11-28T14:00:00.000Z",
      "value": 747646394830
     },
     {
      "ts": "2026-11-28T15:00:00.000Z",
      "value": 747682463841
     },
     {
      "ts": "2026-11-28T16:00:00.000Z",
      "value": 748578344933
     },
     {
      "ts": "2026-11-28T17:00:00.000Z",
      "value": 748538560895
     },
     {
      "ts": "2026-11-28T18:00:00.000Z",
      "value": 750649949554
     },
     {
      "ts": "2026-11-28T19:00:00.000Z",
      "value": 751129024127
     },
     {
      "ts": "2026-11-28T20:00:00.000Z",
      "value": 751122570052
     },
     {
      "ts": "2026-11-28T21:00:00.000Z",
      "value": 752274639596
     },
     {
      "ts": "2026-11-28T22:00:00.000Z",
      "value": 752878848637
     },
     {
      "ts": "2026-11-28T23:00:00.000Z",
      "value": 754072110177
     },
     {
      "ts": "2026-11-29T00:00:00.000Z",
      "value": 755289568341
     },
     {
      "ts": "2026-11-29T01:00:00.000Z",
      "value": 754802661729
     },
     {
      "ts": "2026-11-29T02:00:00.000Z",
      "value": 756284135150
     },
     {
      "ts": "2026-11-29T03:00:00.000Z",
      "value": 757204987906
     },
     {
      "ts": "2026-11-29T04:00:00.000Z",
      "value": 757029113589
     },
     {
      "ts": "2026-11-29T05:00:00.000Z",
      "value": 757980978284
     },
     {
      "ts": "2026-11-29T06:00:00.000Z",
      "value": 759322429070
     },
     {
      "ts": "2026-11-29T07:00:00.000Z",
      "value": 759368204877
     },
     {
      "ts": "2026-11-29T08:00:00.000Z",
      "value": 760764601012
     },
     {
      "ts": "2026-11-29T09:00:00.000Z",
      "value": 761838787432
     },
     {
      "ts": "2026-11-29T10:00:00.000Z",
      "value": 761392884047
     },
     {
      "ts": "2026-11-29T11:00:00.000Z",
      "value": 763221150644
     },
     {
      "ts": "2026-11-29T12:00:00.000Z",
      "value": 763333572728
     },
     {
      "ts": "2026-11-29T13:00:00.000Z",
      "value": 764420102852
     },
     {
      "ts": "2026-11-29T14:00:00.000Z",
      "value": 766290946179
     },
     {
      "ts": "2026-11-29T15:00:00.000Z",
      "value": 765317944377
     },
     {
      "ts": "2026-11-29T16:00:00.000Z",
      "value": 766060036962
     },
     {
      "ts": "2026-11-29T17:00:00.000Z",
      "value": 768056835691
     },
     {
      "ts": "2026-11-29T18:00:00.000Z",
      "value": 768320144251
     },
     {
      "ts": "2026-11-29T19:00:00.000Z",
      "value": 769981016150
     },
     {
      "ts": "2026-11-29T20:00:00.000Z",
      "value": 769286655810
     },
     {
      "ts": "2026-11-29T21:00:00.000Z",
      "value": 771594637754
     },
     {
      "ts": "2026-11-29T22:00:00.000Z",
      "value": 770702087618
     },
     {
      "ts": "2026-11-29T23:00:00.000Z",
      "value": 772805117322
     },
     {
      "ts": "2026-11-30T00:00:00.000Z",
      "value": 772586444664
     },
     {
      "ts": "2026-11-30T01:00:00.000Z",
      "value": 774533843243
     },
     {
      "ts": "2026-11-30T02:00:00.000Z",
      "value": 775310637116
     },
     {
      "ts": "2026-11-30T03:00:00.000Z",
      "value": 775356752430
     },
     {
      "ts": "2026-11-30T04:00:00.000Z",
      "value": 775069451760
     },
     {
      "ts": "2026-11-30T05:00:00.000Z",
      "value": 776289418147
     },
     {
      "ts": "2026-11-30T06:00:00.000Z",
      "value": 778183543227
     },
     {
      "ts": "2026-11-30T07:00:00.000Z",
      "value": 778646109995
     },
     {
      "ts": "2026-11-30T08:00:00.000Z",
      "value": 778829654547
     },
     {
      "ts": "2026-11-30T09:00:00.000Z",
      "value": 779084152468
     },
     {
      "ts": "2026-11-30T10:00:00.000Z",
      "value": 779869442685
     },
     {
      "ts": "2026-11-30T11:00:00.000Z",
      "value": 781145095784
     },
     {
      "ts": "2026-11-30T12:00:00.000Z",
      "value": 782967593068
     },
     {
      "ts": "2026-11-30T13:00:00.000Z",
      "value": 782913593203
     },
     {
      "ts": "2026-11-30T14:00:00.000Z",
      "value": 783223198241
     },
     {
      "ts": "2026-11-30T15:00:00.000Z",
      "value": 783394070368
     },
     {
      "ts": "2026-11-30T16:00:00.000Z",
      "value": 784224305348
     },
     {
      "ts": "2026-11-30T17:00:00.000Z",
      "value": 784855968885
     },
     {
      "ts": "2026-11-30T18:00:00.000Z",
      "value": 786300010105
     },
     {
      "ts": "2026-11-30T19:00:00.000Z",
      "value": 786535379651
     },
     {
      "ts": "2026-11-30T20:00:00.000Z",
      "value": 788166032055
     },
     {
      "ts": "2026-11-30T21:00:00.000Z",
      "value": 789715802147
     },
     {
      "ts": "2026-11-30T22:00:00.000Z",
      "value": 790172666897
     },
     {
      "ts": "2026-11-30T23:00:00.000Z",
      "value": 789751781250
     },
     {
      "ts": "2026-12-01T00:00:00.000Z",
      "value": 791236180544
     },
     {
      "ts": "2026-12-01T01:00:00.000Z",
      "value": 791399781561
     },
     {
      "ts": "2026-12-01T02:00:00.000Z",
      "value": 792380733263
     },
     {
      "ts": "2026-12-01T03:00:00.000Z",
      "value": 793428587126
     },
     {
      "ts": "2026-12-01T04:00:00.000Z",
      "value": 794671120249
     },
     {
      "ts": "2026-12-01T05:00:00.000Z",
      "value": 795489161489
     },
     {
      "ts": "2026-12-01T06:00:00.000Z",
      "value": 794783681307
     },
     {
      "ts": "2026-12-01T07:00:00.000Z",
      "value": 797338584790
     },
     {
      "ts": "2026-12-01T08:00:00.000Z",
      "value": 797389779076
     },
     {
      "ts": "2026-12-01T09:00:00.000Z",
      "value": 797455799480
     },
     {
      "ts": "2026-12-01T10:00:00.000Z",
      "value": 797802997466
     },
     {
      "ts": "2026-12-01T11:00:00.000Z",
      "value": 798625913703
     },
     {
      "ts": "2026-12-01T12:00:00.000Z",
      "value": 801253752924
     },
     {
      "ts": "2026-12-01T13:00:00.000Z",
      "value": 801728525919
     },
     {
      "ts": "2026-12-01T14:00:00.000Z",
      "value": 801035075384
     },
     {
      "ts": "2026-12-01T15:00:00.000Z",
      "value": 803359218293
     },
     {
      "ts": "2026-12-01T16:00:00.000Z",
      "value": 803680361538
     },
     {
      "ts": "2026-12-01T17:00:00.000Z",
      "value": 803761638824
     },
     {
      "ts": "2026-12-01T18:00:00.000Z",
      "value": 805671250919
     },
     {
      "ts": "2026-12-01T19:00:00.000Z",
      "value": 805558810249
     },
     {
      "ts": "2026-12-01T20:00:00.000Z",
      "value": 807193008831
     },
     {
      "ts": "2026-12-01T21:00:00.000Z",
      "value": 806603463974
     },
     {
      "ts": "2026-12-01T22:00:00.000Z",
      "value": 808416899921
     },
     {
      "ts": "2026-12-01T23:00:00.000Z",
      "value": 809375946678
     },
     {
      "ts": "2026-12-02T00:00:00.000Z",
      "value": 809263212276
     },
     {
      "ts": "2026-12-02T01:00:00.000Z",
      "value": 809500159729
     },
     {
      "ts": "2026-12-02T02:00:00.000Z",
      "value": 810799694979
     },
     {
      "ts": "2026-12-02T03:00:00.000Z",
      "value": 811947880804
     },
     {
      "ts": "2026-12-02T04:00:00.000Z",
      "value": 812938029741
     },
     {
      "ts": "2026-12-02T05:00:00.000Z",
      "value": 813138772855
     },
     {
      "ts": "2026-12-02T06:00:00.000Z",
      "value": 813438812540
     },
     {
      "ts": "2026-12-02T07:00:00.000Z",
      "value": 814316084585
     },
     {
      "ts": "2026-12-02T08:00:00.000Z",
      "value": 815287465211
     },
     {
      "ts": "2026-12-02T09:00:00.000Z",
      "value": 816676837476
     },
     {
      "ts": "2026-12-02T10:00:00.000Z",
      "value": 817084329553
     },
     {
      "ts": "2026-12-02T11:00:00.000Z",
      "value": 817283287389
     },
     {
      "ts": "2026-12-02T12:00:00.000Z",
      "value": 817740294237
     },
     {
      "ts": "2026-12-02T13:00:00.000Z",
      "value": 820047299618
     },
     {
      "ts": "2026-12-02T14:00:00.000Z",
      "value": 819548303932
     },
     {
      "ts": "2026-12-02T15:00:00.000Z",
      "value": 819950258022
     },
     {
      "ts": "2026-12-02T16:00:00.000Z",
      "value": 821338055830
     },
     {
      "ts": "2026-12-02T17:00:00.000Z",
      "value": 822783618287
     },
     {
      "ts": "2026-12-02T18:00:00.000Z",
      "value": 823454421750
     },
     {
      "ts": "2026-12-02T19:00:00.000Z",
      "value": 824406078485
     },
     {
      "ts": "2026-12-02T20:00:00.000Z",
      "value": 824048866811
     },
     {
      "ts": "2026-12-02T21:00:00.000Z",
      "value": 825540623703
     },
     {
      "ts": "2026-12-02T22:00:00.000Z",
      "value": 826547706737
     },
     {
      "ts": "2026-12-02T23:00:00.000Z",
      "value": 826742124130
     }
    ],
    "source": "sample"
   },
   "runningAgents": {
    "value": [
     {
      "ts": "2026-11-26T00:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-26T01:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-26T02:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-26T03:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-26T04:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-26T05:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-26T06:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-26T07:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-11-26T08:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-26T09:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-26T10:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-11-26T11:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-26T12:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-26T13:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-26T14:00:00.000Z",
      "value": 7
     },
     {
      "ts": "2026-11-26T15:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-26T16:00:00.000Z",
      "value": 7
     },
     {
      "ts": "2026-11-26T17:00:00.000Z",
      "value": 8
     },
     {
      "ts": "2026-11-26T18:00:00.000Z",
      "value": 8
     },
     {
      "ts": "2026-11-26T19:00:00.000Z",
      "value": 7
     },
     {
      "ts": "2026-11-26T20:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-26T21:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-26T22:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-26T23:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-27T00:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-27T01:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-27T02:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-11-27T03:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-11-27T04:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-27T05:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-27T06:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-11-27T07:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-27T08:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-27T09:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-27T10:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-27T11:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-27T12:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-27T13:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-27T14:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-27T15:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-27T16:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-27T17:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-27T18:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-27T19:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-27T20:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-27T21:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-27T22:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-27T23:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-28T00:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-28T01:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-28T02:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-28T03:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-28T04:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-28T05:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-28T06:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-28T07:00:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-11-28T08:00:00.000Z",
      "value": 19
     },
     {
      "ts": "2026-11-28T09:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-11-28T10:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-11-28T11:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-11-28T12:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-28T13:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-28T14:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-11-28T15:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-11-28T16:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-11-28T17:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-28T18:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-28T19:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-28T20:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-11-28T21:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-28T22:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-28T23:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-11-29T00:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-11-29T01:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-11-29T02:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-29T03:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-11-29T04:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-11-29T05:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-11-29T06:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-11-29T07:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-29T08:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-29T09:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-29T10:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-29T11:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-29T12:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-29T13:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-29T14:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-11-29T15:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-29T16:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-11-29T17:00:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-11-29T18:00:00.000Z",
      "value": 20
     },
     {
      "ts": "2026-11-29T19:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-11-29T20:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-11-29T21:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-11-29T22:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-29T23:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-30T00:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-30T01:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-30T02:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-30T03:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-30T04:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-30T05:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-30T06:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-30T07:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-30T08:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-30T09:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-30T10:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-30T11:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-30T12:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-30T13:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-30T14:00:00.000Z",
      "value": 10
     },
     {
      "ts": "2026-11-30T15:00:00.000Z",
      "value": 8
     },
     {
      "ts": "2026-11-30T16:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-30T17:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-30T18:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-11-30T19:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-30T20:00:00.000Z",
      "value": 11
     },
     {
      "ts": "2026-11-30T21:00:00.000Z",
      "value": 9
     },
     {
      "ts": "2026-11-30T22:00:00.000Z",
      "value": 12
     },
     {
      "ts": "2026-11-30T23:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-12-01T00:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-12-01T01:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-01T02:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-01T03:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-12-01T04:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-01T05:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-01T06:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-01T07:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-01T08:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-01T09:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-01T10:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-12-01T11:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-01T12:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-01T13:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-01T14:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-01T15:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-12-01T16:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-01T17:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-01T18:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-01T19:00:00.000Z",
      "value": 20
     },
     {
      "ts": "2026-12-01T20:00:00.000Z",
      "value": 20
     },
     {
      "ts": "2026-12-01T21:00:00.000Z",
      "value": 20
     },
     {
      "ts": "2026-12-01T22:00:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-01T23:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-02T00:00:00.000Z",
      "value": 13
     },
     {
      "ts": "2026-12-02T01:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T02:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-02T03:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T04:00:00.000Z",
      "value": 18
     },
     {
      "ts": "2026-12-02T05:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T06:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-02T07:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T08:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T09:00:00.000Z",
      "value": 20
     },
     {
      "ts": "2026-12-02T10:00:00.000Z",
      "value": 21
     },
     {
      "ts": "2026-12-02T11:00:00.000Z",
      "value": 23
     },
     {
      "ts": "2026-12-02T12:00:00.000Z",
      "value": 24
     },
     {
      "ts": "2026-12-02T13:00:00.000Z",
      "value": 20
     },
     {
      "ts": "2026-12-02T14:00:00.000Z",
      "value": 20
     },
     {
      "ts": "2026-12-02T15:00:00.000Z",
      "value": 21
     },
     {
      "ts": "2026-12-02T16:00:00.000Z",
      "value": 19
     },
     {
      "ts": "2026-12-02T17:00:00.000Z",
      "value": 17
     },
     {
      "ts": "2026-12-02T18:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-02T19:00:00.000Z",
      "value": 14
     },
     {
      "ts": "2026-12-02T20:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-02T21:00:00.000Z",
      "value": 16
     },
     {
      "ts": "2026-12-02T22:00:00.000Z",
      "value": 15
     },
     {
      "ts": "2026-12-02T23:00:00.000Z",
      "value": 15
     }
    ],
    "source": "sample"
   },
   "dockerContainers": {
    "value": [
     {
      "ts": "2026-11-26T00:00:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-11-26T01:00:00.000Z",
      "value": 44
     },
     {
      "ts": "2026-11-26T02:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-11-26T03:00:00.000Z",
      "value": 46
     },
     {
      "ts": "2026-11-26T04:00:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-11-26T05:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-11-26T06:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-26T07:00:00.000Z",
      "value": 44
     },
     {
      "ts": "2026-11-26T08:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-11-26T09:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-11-26T10:00:00.000Z",
      "value": 46
     },
     {
      "ts": "2026-11-26T11:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-26T12:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-26T13:00:00.000Z",
      "value": 44
     },
     {
      "ts": "2026-11-26T14:00:00.000Z",
      "value": 46
     },
     {
      "ts": "2026-11-26T15:00:00.000Z",
      "value": 48
     },
     {
      "ts": "2026-11-26T16:00:00.000Z",
      "value": 47
     },
     {
      "ts": "2026-11-26T17:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-26T18:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-11-26T19:00:00.000Z",
      "value": 47
     },
     {
      "ts": "2026-11-26T20:00:00.000Z",
      "value": 48
     },
     {
      "ts": "2026-11-26T21:00:00.000Z",
      "value": 49
     },
     {
      "ts": "2026-11-26T22:00:00.000Z",
      "value": 49
     },
     {
      "ts": "2026-11-26T23:00:00.000Z",
      "value": 48
     },
     {
      "ts": "2026-11-27T00:00:00.000Z",
      "value": 46
     },
     {
      "ts": "2026-11-27T01:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-27T02:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-27T03:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-27T04:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-27T05:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-11-27T06:00:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-11-27T07:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-11-27T08:00:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-11-27T09:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-27T10:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-11-27T11:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-27T12:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-27T13:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-27T14:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-27T15:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-27T16:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-27T17:00:00.000Z",
      "value": 35
     },
     {
      "ts": "2026-11-27T18:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-27T19:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-27T20:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-27T21:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-27T22:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-11-27T23:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-11-28T00:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-11-28T01:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-28T02:00:00.000Z",
      "value": 35
     },
     {
      "ts": "2026-11-28T03:00:00.000Z",
      "value": 35
     },
     {
      "ts": "2026-11-28T04:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-28T05:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-11-28T06:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-11-28T07:00:00.000Z",
      "value": 34
     },
     {
      "ts": "2026-11-28T08:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-28T09:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-28T10:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-28T11:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-11-28T12:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-28T13:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-11-28T14:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-11-28T15:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-11-28T16:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-11-28T17:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-11-28T18:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-28T19:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-28T20:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-28T21:00:00.000Z",
      "value": 35
     },
     {
      "ts": "2026-11-28T22:00:00.000Z",
      "value": 35
     },
     {
      "ts": "2026-11-28T23:00:00.000Z",
      "value": 35
     },
     {
      "ts": "2026-11-29T00:00:00.000Z",
      "value": 34
     },
     {
      "ts": "2026-11-29T01:00:00.000Z",
      "value": 33
     },
     {
      "ts": "2026-11-29T02:00:00.000Z",
      "value": 31
     },
     {
      "ts": "2026-11-29T03:00:00.000Z",
      "value": 34
     },
     {
      "ts": "2026-11-29T04:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-11-29T05:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-29T06:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-11-29T07:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-29T08:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-29T09:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-11-29T10:00:00.000Z",
      "value": 35
     },
     {
      "ts": "2026-11-29T11:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-11-29T12:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-29T13:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-29T14:00:00.000Z",
      "value": 35
     },
     {
      "ts": "2026-11-29T15:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-11-29T16:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-29T17:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-29T18:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-11-29T19:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-29T20:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-29T21:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-11-29T22:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-11-29T23:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-11-30T00:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-11-30T01:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-30T02:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-11-30T03:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-30T04:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-30T05:00:00.000Z",
      "value": 35
     },
     {
      "ts": "2026-11-30T06:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-11-30T07:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-30T08:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-11-30T09:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-11-30T10:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-11-30T11:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-30T12:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-30T13:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-30T14:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-30T15:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-11-30T16:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-30T17:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-11-30T18:00:00.000Z",
      "value": 46
     },
     {
      "ts": "2026-11-30T19:00:00.000Z",
      "value": 47
     },
     {
      "ts": "2026-11-30T20:00:00.000Z",
      "value": 47
     },
     {
      "ts": "2026-11-30T21:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-11-30T22:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-11-30T23:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-12-01T00:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-12-01T01:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-12-01T02:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-12-01T03:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-12-01T04:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-12-01T05:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-12-01T06:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-01T07:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-12-01T08:00:00.000Z",
      "value": 44
     },
     {
      "ts": "2026-12-01T09:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-12-01T10:00:00.000Z",
      "value": 46
     },
     {
      "ts": "2026-12-01T11:00:00.000Z",
      "value": 44
     },
     {
      "ts": "2026-12-01T12:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-12-01T13:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-12-01T14:00:00.000Z",
      "value": 44
     },
     {
      "ts": "2026-12-01T15:00:00.000Z",
      "value": 46
     },
     {
      "ts": "2026-12-01T16:00:00.000Z",
      "value": 48
     },
     {
      "ts": "2026-12-01T17:00:00.000Z",
      "value": 48
     },
     {
      "ts": "2026-12-01T18:00:00.000Z",
      "value": 48
     },
     {
      "ts": "2026-12-01T19:00:00.000Z",
      "value": 46
     },
     {
      "ts": "2026-12-01T20:00:00.000Z",
      "value": 44
     },
     {
      "ts": "2026-12-01T21:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-01T22:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-12-01T23:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T00:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-12-02T01:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-12-02T02:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-12-02T03:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-12-02T04:00:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T05:00:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T06:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T07:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T08:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-12-02T09:00:00.000Z",
      "value": 37
     },
     {
      "ts": "2026-12-02T10:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-12-02T11:00:00.000Z",
      "value": 36
     },
     {
      "ts": "2026-12-02T12:00:00.000Z",
      "value": 38
     },
     {
      "ts": "2026-12-02T13:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T14:00:00.000Z",
      "value": 39
     },
     {
      "ts": "2026-12-02T15:00:00.000Z",
      "value": 40
     },
     {
      "ts": "2026-12-02T16:00:00.000Z",
      "value": 41
     },
     {
      "ts": "2026-12-02T17:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-12-02T18:00:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T19:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-12-02T20:00:00.000Z",
      "value": 45
     },
     {
      "ts": "2026-12-02T21:00:00.000Z",
      "value": 43
     },
     {
      "ts": "2026-12-02T22:00:00.000Z",
      "value": 42
     },
     {
      "ts": "2026-12-02T23:00:00.000Z",
      "value": 39
     }
    ],
    "source": "sample"
   },
   "annotations": {
    "value": [
     {
      "ts": "2026-11-28T14:00:00Z",
      "label": "Disk +38 GB in 2 h - PAN-5455 stack rebuild",
      "targetKind": "issue",
      "targetId": "issue:PAN-5455"
     },
     {
      "ts": "2026-11-30T03:00:00Z",
      "label": "Memory 96% - 14 review agents at once",
      "targetKind": "issue",
      "targetId": "issue:PAN-5834"
     }
    ],
    "source": "sample"
   }
  }
 }
};
