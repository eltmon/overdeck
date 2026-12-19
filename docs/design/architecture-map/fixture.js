// PAN-6711 mockup fixture: hand-edited from a real `pan map impact` run; see README.md "Fixture".
window.ARCH_MAP_FIXTURE = {
  "projects": [
    {
      "key": "overdeck",
      "name": "Overdeck"
    },
    {
      "key": "mind-your-now",
      "name": "Mind Your Now"
    },
    {
      "key": "dfai",
      "name": "DFAI"
    }
  ],
  "list": {
    "projectKey": "overdeck",
    "defaultMap": "architecture",
    "maps": [
      {
        "name": "architecture",
        "title": "Overdeck",
        "file": "/home/you/Projects/overdeck/.pan/maps/architecture.map.json",
        "boxes": 13,
        "edges": 15,
        "errors": []
      },
      {
        "name": "pipeline",
        "title": "Pipeline internals",
        "file": "/home/you/Projects/overdeck/.pan/maps/pipeline.map.json",
        "boxes": 9,
        "edges": 11,
        "errors": []
      }
    ]
  },
  "map": {
    "version": 1,
    "name": "architecture",
    "title": "Overdeck",
    "description": "A sample map of Overdeck for the PAN-6711 mockup. It is not committed to .pan/maps/.",
    "groups": [
      {
        "id": "surfaces",
        "label": "Surfaces"
      },
      {
        "id": "dashboard",
        "label": "Dashboard"
      },
      {
        "id": "engine",
        "label": "Engine"
      },
      {
        "id": "outside",
        "label": "Outside"
      }
    ],
    "boxes": [
      {
        "id": "cli",
        "label": "CLI",
        "group": "surfaces",
        "kind": "module",
        "description": "The pan command.",
        "paths": [
          {
            "globs": [
              "src/cli/**"
            ]
          }
        ]
      },
      {
        "id": "docs",
        "label": "Docs",
        "group": "surfaces",
        "kind": "other",
        "description": "Developer docs and the published site pages.",
        "paths": [
          {
            "globs": [
              "docs/**",
              "features/**",
              "configuration/**",
              "reference/**"
            ]
          }
        ]
      },
      {
        "id": "dashboard-server",
        "label": "Dashboard server",
        "group": "dashboard",
        "kind": "service",
        "description": "Effect HTTP routes and the WebSocket planes.",
        "paths": [
          {
            "globs": [
              "src/dashboard/server/**"
            ]
          }
        ]
      },
      {
        "id": "dashboard-frontend",
        "label": "Dashboard frontend",
        "group": "dashboard",
        "kind": "module",
        "description": "The React app.",
        "paths": [
          {
            "globs": [
              "src/dashboard/frontend/**"
            ]
          }
        ]
      },
      {
        "id": "contracts",
        "label": "Contracts",
        "group": "dashboard",
        "kind": "package",
        "description": "Types shared by the server, the frontend and the CLI.",
        "paths": [
          {
            "globs": [
              "packages/contracts/**"
            ]
          }
        ]
      },
      {
        "id": "arch-map",
        "label": "Arch-map engine",
        "group": "engine",
        "kind": "library",
        "description": "Maps, validation and the impact engine.",
        "paths": [
          {
            "globs": [
              "src/lib/arch-map/**"
            ]
          }
        ]
      },
      {
        "id": "cloister",
        "label": "Pipeline (Cloister)",
        "group": "engine",
        "kind": "library",
        "description": "Verification, review and merge gates.",
        "paths": [
          {
            "globs": [
              "src/lib/cloister/**"
            ]
          }
        ]
      },
      {
        "id": "xbrief",
        "label": "xBRIEF plans",
        "group": "engine",
        "kind": "library",
        "description": "Plans, items and continue files.",
        "paths": [
          {
            "globs": [
              "src/lib/xbrief/**",
              "src/lib/pan-dir/**"
            ]
          }
        ]
      },
      {
        "id": "terminal",
        "label": "Terminal backends",
        "group": "engine",
        "kind": "library",
        "description": "Herdr and tmux.",
        "paths": [
          {
            "globs": [
              "src/lib/terminal-backends/**",
              "src/lib/tmux.ts"
            ]
          }
        ]
      },
      {
        "id": "forge",
        "label": "Forge and tracker",
        "group": "engine",
        "kind": "library",
        "description": "GitHub, GitLab and issue trackers.",
        "paths": [
          {
            "globs": [
              "src/lib/forge*.ts",
              "src/lib/tracker/**"
            ]
          }
        ]
      },
      {
        "id": "projects",
        "label": "Projects and repos",
        "group": "engine",
        "kind": "library",
        "description": "projects.yaml, repos and workspaces.",
        "paths": [
          {
            "globs": [
              "src/lib/projects.ts",
              "src/lib/projects/**",
              "src/lib/project-repos.ts",
              "src/lib/overdeck/**"
            ]
          }
        ]
      },
      {
        "id": "github",
        "label": "GitHub",
        "group": "outside",
        "kind": "external",
        "description": "Pull requests, issues and checks.",
        "paths": []
      },
      {
        "id": "git",
        "label": "Git",
        "group": "outside",
        "kind": "external",
        "description": "Local checkouts and worktrees.",
        "paths": []
      }
    ],
    "edges": [
      {
        "from": "cli",
        "to": "arch-map",
        "label": "pan map"
      },
      {
        "from": "cli",
        "to": "dashboard-server",
        "label": "HTTP"
      },
      {
        "from": "cli",
        "to": "xbrief",
        "label": "pan task"
      },
      {
        "from": "dashboard-frontend",
        "to": "dashboard-server",
        "label": "/ws/rpc + REST"
      },
      {
        "from": "dashboard-frontend",
        "to": "contracts",
        "label": "types"
      },
      {
        "from": "dashboard-server",
        "to": "contracts",
        "label": "types"
      },
      {
        "from": "dashboard-server",
        "to": "arch-map",
        "label": "map routes"
      },
      {
        "from": "dashboard-server",
        "to": "cloister",
        "label": "gates"
      },
      {
        "from": "dashboard-server",
        "to": "terminal",
        "label": "PTY"
      },
      {
        "from": "arch-map",
        "to": "xbrief",
        "label": "files_scope"
      },
      {
        "from": "arch-map",
        "to": "forge",
        "label": "PRs"
      },
      {
        "from": "arch-map",
        "to": "projects",
        "label": "repos"
      },
      {
        "from": "cloister",
        "to": "forge",
        "label": "merge"
      },
      {
        "from": "forge",
        "to": "github",
        "label": "gh API"
      },
      {
        "from": "projects",
        "to": "git",
        "label": "worktrees"
      }
    ]
  },
  "impact": {
    "projectKey": "overdeck",
    "map": {
      "name": "architecture",
      "title": "Overdeck",
      "file": "/home/you/Projects/overdeck/.pan/maps/architecture.map.json"
    },
    "generatedAt": "2026-12-19T02:45:15.080Z",
    "inputs": {
      "issues": [
        "PAN-6711",
        "PAN-6658",
        "PAN-6725"
      ],
      "plans": [],
      "ranges": [
        "origin/main~3..origin/main"
      ],
      "repo": null,
      "since": null
    },
    "boxes": [
      {
        "boxId": "arch-map",
        "label": "Arch-map engine",
        "state": "made",
        "counts": {
          "made": 4,
          "in_progress": 2,
          "proposed": 0
        },
        "changes": [
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/lib/arch-map/__tests__/impact.test.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/lib/arch-map/__tests__/impact.test.ts",
            "source": {
              "kind": "pull-request",
              "issueId": "PAN-6658",
              "repo": "overdeck",
              "url": "https://github.com/eltmon/overdeck/pull/6746",
              "state": "merged"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/lib/arch-map/__tests__/impact.test.ts"
            }
          },
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/lib/arch-map/impact.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/lib/arch-map/impact.ts",
            "source": {
              "kind": "pull-request",
              "issueId": "PAN-6658",
              "repo": "overdeck",
              "url": "https://github.com/eltmon/overdeck/pull/6746",
              "state": "merged"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/lib/arch-map/impact.ts"
            }
          },
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/lib/arch-map/store.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/lib/arch-map/store.ts",
            "source": {
              "kind": "pull-request",
              "issueId": "PAN-6658",
              "repo": "overdeck",
              "url": "https://github.com/eltmon/overdeck/pull/6746",
              "state": "merged"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/lib/arch-map/store.ts"
            }
          },
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/lib/arch-map/validate.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/lib/arch-map/validate.ts",
            "source": {
              "kind": "pull-request",
              "issueId": "PAN-6658",
              "repo": "overdeck",
              "url": "https://github.com/eltmon/overdeck/pull/6746",
              "state": "merged"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/lib/arch-map/validate.ts"
            }
          },
          {
            "state": "in_progress",
            "repo": "overdeck",
            "path": "src/lib/arch-map/open-targets.ts",
            "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/src/lib/arch-map/open-targets.ts",
            "source": {
              "kind": "workspace",
              "issueId": "PAN-6711",
              "repo": "overdeck",
              "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
              "uncommitted": false
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "src/lib/arch-map/open-targets.ts"
            }
          },
          {
            "state": "in_progress",
            "repo": "overdeck",
            "path": "src/lib/arch-map/request.ts",
            "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/src/lib/arch-map/request.ts",
            "source": {
              "kind": "workspace",
              "issueId": "PAN-6711",
              "repo": "overdeck",
              "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
              "uncommitted": false
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "src/lib/arch-map/request.ts"
            }
          }
        ]
      },
      {
        "boxId": "cli",
        "label": "CLI",
        "state": "made",
        "counts": {
          "made": 3,
          "in_progress": 1,
          "proposed": 1
        },
        "changes": [
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/cli/commands/conversations/__tests__/search-failure.test.ts",
            "absolutePath": null,
            "source": {
              "kind": "commit",
              "repo": "overdeck",
              "sha": "18f5ad4d391b441089daa195778bf3fb7224cf17",
              "subject": "PAN-6730: pan conversations search --semantic crashes with a stack trace when the embedding API key has expired (#6753)",
              "authoredAt": "2026-12-18T21:39:36-05:00"
            },
            "open": null
          },
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/cli/commands/conversations/search.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/cli/commands/conversations/search.ts",
            "source": {
              "kind": "commit",
              "repo": "overdeck",
              "sha": "18f5ad4d391b441089daa195778bf3fb7224cf17",
              "subject": "PAN-6730: pan conversations search --semantic crashes with a stack trace when the embedding API key has expired (#6753)",
              "authoredAt": "2026-12-18T21:39:36-05:00"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/cli/commands/conversations/search.ts"
            }
          },
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/cli/commands/map.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/cli/commands/map.ts",
            "source": {
              "kind": "pull-request",
              "issueId": "PAN-6658",
              "repo": "overdeck",
              "url": "https://github.com/eltmon/overdeck/pull/6746",
              "state": "merged"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/cli/commands/map.ts"
            }
          },
          {
            "state": "in_progress",
            "repo": "overdeck",
            "path": "src/cli/commands/map.ts",
            "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/src/cli/commands/map.ts",
            "source": {
              "kind": "workspace",
              "issueId": "PAN-6711",
              "repo": "overdeck",
              "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
              "uncommitted": false
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "src/cli/commands/map.ts"
            }
          },
          {
            "state": "proposed",
            "repo": "overdeck",
            "path": "src/cli/commands/__tests__/map.test.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/cli/commands/__tests__/map.test.ts",
            "source": {
              "kind": "plan-item",
              "issueId": "PAN-6711",
              "plan": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/.pan/specs/2026-12-18-PAN-6711-architecture-map-view-impact-overlay-in-the-dashboard-with-click-through-to-plan-items-prs-and-files.xbrief.json",
              "itemId": "request-builder",
              "itemTitle": "Add buildImpactRequest in src/lib/arch-map/request.ts and route pan map impact through it"
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "src/cli/commands/__tests__/map.test.ts"
            }
          }
        ]
      },
      {
        "boxId": "contracts",
        "label": "Contracts",
        "state": "in_progress",
        "counts": {
          "made": 0,
          "in_progress": 2,
          "proposed": 0
        },
        "changes": [
          {
            "state": "in_progress",
            "repo": "overdeck",
            "path": "packages/contracts/src/arch-map.ts",
            "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/packages/contracts/src/arch-map.ts",
            "source": {
              "kind": "workspace",
              "issueId": "PAN-6711",
              "repo": "overdeck",
              "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
              "uncommitted": false
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "packages/contracts/src/arch-map.ts"
            }
          },
          {
            "state": "in_progress",
            "repo": "overdeck",
            "path": "packages/contracts/src/telemetry.ts",
            "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/packages/contracts/src/telemetry.ts",
            "source": {
              "kind": "workspace",
              "issueId": "PAN-6711",
              "repo": "overdeck",
              "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
              "uncommitted": false
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "packages/contracts/src/telemetry.ts"
            }
          }
        ]
      },
      {
        "boxId": "dashboard-frontend",
        "label": "Dashboard frontend",
        "state": "made",
        "counts": {
          "made": 2,
          "in_progress": 0,
          "proposed": 0
        },
        "changes": [
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/dashboard/frontend/src/App/StandaloneRoutes.tsx",
            "absolutePath": "/home/you/Projects/overdeck/src/dashboard/frontend/src/App/StandaloneRoutes.tsx",
            "source": {
              "kind": "commit",
              "repo": "overdeck",
              "sha": "5c726f401d9e4cba185f5c4bca6aba949b114df2",
              "subject": "PAN-6704: Pop-out diff: retries forever on a bad diff source and hides the 404; conversation id in OVERDECK_CONVERSATION isn't accepted by /api/conversations (#6744)",
              "authoredAt": "2026-12-18T21:37:41-05:00"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/dashboard/frontend/src/App/StandaloneRoutes.tsx"
            }
          },
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/dashboard/frontend/src/App/__tests__/StandaloneDiffPopoutRoute.test.tsx",
            "absolutePath": "/home/you/Projects/overdeck/src/dashboard/frontend/src/App/__tests__/StandaloneDiffPopoutRoute.test.tsx",
            "source": {
              "kind": "commit",
              "repo": "overdeck",
              "sha": "5c726f401d9e4cba185f5c4bca6aba949b114df2",
              "subject": "PAN-6704: Pop-out diff: retries forever on a bad diff source and hides the 404; conversation id in OVERDECK_CONVERSATION isn't accepted by /api/conversations (#6744)",
              "authoredAt": "2026-12-18T21:37:41-05:00"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/dashboard/frontend/src/App/__tests__/StandaloneDiffPopoutRoute.test.tsx"
            }
          }
        ]
      },
      {
        "boxId": "dashboard-server",
        "label": "Dashboard server",
        "state": "in_progress",
        "counts": {
          "made": 0,
          "in_progress": 5,
          "proposed": 0
        },
        "changes": [
          {
            "state": "in_progress",
            "repo": "overdeck",
            "path": "src/dashboard/server/__tests__/arch-maps-route.test.ts",
            "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/src/dashboard/server/__tests__/arch-maps-route.test.ts",
            "source": {
              "kind": "workspace",
              "issueId": "PAN-6711",
              "repo": "overdeck",
              "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
              "uncommitted": false
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "src/dashboard/server/__tests__/arch-maps-route.test.ts"
            }
          },
          {
            "state": "in_progress",
            "repo": "overdeck",
            "path": "src/dashboard/server/__tests__/isolated-agent-fence.test.ts",
            "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/src/dashboard/server/__tests__/isolated-agent-fence.test.ts",
            "source": {
              "kind": "workspace",
              "issueId": "PAN-6711",
              "repo": "overdeck",
              "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
              "uncommitted": false
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "src/dashboard/server/__tests__/isolated-agent-fence.test.ts"
            }
          },
          {
            "state": "in_progress",
            "repo": "overdeck",
            "path": "src/dashboard/server/route-scopes.ts",
            "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/src/dashboard/server/route-scopes.ts",
            "source": {
              "kind": "workspace",
              "issueId": "PAN-6711",
              "repo": "overdeck",
              "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
              "uncommitted": false
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "src/dashboard/server/route-scopes.ts"
            }
          },
          {
            "state": "in_progress",
            "repo": "overdeck",
            "path": "src/dashboard/server/routes/arch-maps.ts",
            "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/src/dashboard/server/routes/arch-maps.ts",
            "source": {
              "kind": "workspace",
              "issueId": "PAN-6711",
              "repo": "overdeck",
              "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
              "uncommitted": true
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "src/dashboard/server/routes/arch-maps.ts"
            }
          },
          {
            "state": "in_progress",
            "repo": "overdeck",
            "path": "src/dashboard/server/server.ts",
            "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/src/dashboard/server/server.ts",
            "source": {
              "kind": "workspace",
              "issueId": "PAN-6711",
              "repo": "overdeck",
              "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
              "uncommitted": false
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "src/dashboard/server/server.ts"
            }
          }
        ]
      },
      {
        "boxId": "docs",
        "label": "Docs",
        "state": "proposed",
        "counts": {
          "made": 0,
          "in_progress": 0,
          "proposed": 8
        },
        "changes": [
          {
            "state": "proposed",
            "repo": "overdeck",
            "path": "docs/DASHBOARD-ARCHITECTURE.md",
            "absolutePath": "/home/you/Projects/overdeck/docs/DASHBOARD-ARCHITECTURE.md",
            "source": {
              "kind": "plan-item",
              "issueId": "PAN-6711",
              "plan": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/.pan/specs/2026-12-18-PAN-6711-architecture-map-view-impact-overlay-in-the-dashboard-with-click-through-to-plan-items-prs-and-files.xbrief.json",
              "itemId": "docs",
              "itemTitle": "Document the architecture map routes in features/architecture-maps.mdx, DASHBOARD-ARCHITECTURE.md, the changelog and the codebase map"
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "docs/DASHBOARD-ARCHITECTURE.md"
            }
          },
          {
            "state": "proposed",
            "repo": "overdeck",
            "path": "docs/design/architecture-map/APPROVAL.md",
            "absolutePath": null,
            "source": {
              "kind": "plan-item",
              "issueId": "PAN-6711",
              "plan": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/.pan/specs/2026-12-18-PAN-6711-architecture-map-view-impact-overlay-in-the-dashboard-with-click-through-to-plan-items-prs-and-files.xbrief.json",
              "itemId": "operator-approval",
              "itemTitle": "Ask the operator about the mockup and record the approved layout in the PRD and on PAN-6725"
            },
            "open": null
          },
          {
            "state": "proposed",
            "repo": "overdeck",
            "path": "docs/design/architecture-map/README.md",
            "absolutePath": null,
            "source": {
              "kind": "plan-item",
              "issueId": "PAN-6711",
              "plan": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/.pan/specs/2026-12-18-PAN-6711-architecture-map-view-impact-overlay-in-the-dashboard-with-click-through-to-plan-items-prs-and-files.xbrief.json",
              "itemId": "mockup",
              "itemTitle": "Build the interactive architecture map view mockup in docs/design/architecture-map/"
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "docs/design/architecture-map/README.md"
            }
          },
          {
            "state": "proposed",
            "repo": "overdeck",
            "path": "docs/design/architecture-map/fixture.js",
            "absolutePath": null,
            "source": {
              "kind": "plan-item",
              "issueId": "PAN-6711",
              "plan": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/.pan/specs/2026-12-18-PAN-6711-architecture-map-view-impact-overlay-in-the-dashboard-with-click-through-to-plan-items-prs-and-files.xbrief.json",
              "itemId": "mockup",
              "itemTitle": "Build the interactive architecture map view mockup in docs/design/architecture-map/"
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "docs/design/architecture-map/fixture.js"
            }
          },
          {
            "state": "proposed",
            "repo": "overdeck",
            "path": "docs/design/architecture-map/index.html",
            "absolutePath": null,
            "source": {
              "kind": "plan-item",
              "issueId": "PAN-6711",
              "plan": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/.pan/specs/2026-12-18-PAN-6711-architecture-map-view-impact-overlay-in-the-dashboard-with-click-through-to-plan-items-prs-and-files.xbrief.json",
              "itemId": "mockup",
              "itemTitle": "Build the interactive architecture map view mockup in docs/design/architecture-map/"
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "docs/design/architecture-map/index.html"
            }
          },
          {
            "state": "proposed",
            "repo": "overdeck",
            "path": "docs/design/architecture-map/screenshots/*.png",
            "absolutePath": null,
            "source": {
              "kind": "plan-item",
              "issueId": "PAN-6711",
              "plan": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/.pan/specs/2026-12-18-PAN-6711-architecture-map-view-impact-overlay-in-the-dashboard-with-click-through-to-plan-items-prs-and-files.xbrief.json",
              "itemId": "mockup",
              "itemTitle": "Build the interactive architecture map view mockup in docs/design/architecture-map/"
            },
            "open": null
          },
          {
            "state": "proposed",
            "repo": "overdeck",
            "path": "docs/design/architecture-map/tools/shots.mjs",
            "absolutePath": null,
            "source": {
              "kind": "plan-item",
              "issueId": "PAN-6711",
              "plan": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/.pan/specs/2026-12-18-PAN-6711-architecture-map-view-impact-overlay-in-the-dashboard-with-click-through-to-plan-items-prs-and-files.xbrief.json",
              "itemId": "mockup",
              "itemTitle": "Build the interactive architecture map view mockup in docs/design/architecture-map/"
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "docs/design/architecture-map/tools/shots.mjs"
            }
          },
          {
            "state": "proposed",
            "repo": "overdeck",
            "path": "features/architecture-maps.mdx",
            "absolutePath": "/home/you/Projects/overdeck/features/architecture-maps.mdx",
            "source": {
              "kind": "plan-item",
              "issueId": "PAN-6711",
              "plan": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/.pan/specs/2026-12-18-PAN-6711-architecture-map-view-impact-overlay-in-the-dashboard-with-click-through-to-plan-items-prs-and-files.xbrief.json",
              "itemId": "docs",
              "itemTitle": "Document the architecture map routes in features/architecture-maps.mdx, DASHBOARD-ARCHITECTURE.md, the changelog and the codebase map"
            },
            "open": {
              "rootId": "issue:PAN-6711",
              "path": "features/architecture-maps.mdx"
            }
          }
        ]
      },
      {
        "boxId": "projects",
        "label": "Projects and repos",
        "state": "made",
        "counts": {
          "made": 4,
          "in_progress": 0,
          "proposed": 0
        },
        "changes": [
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/lib/overdeck/__tests__/conversation-diffs.test.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/lib/overdeck/__tests__/conversation-diffs.test.ts",
            "source": {
              "kind": "commit",
              "repo": "overdeck",
              "sha": "5c726f401d9e4cba185f5c4bca6aba949b114df2",
              "subject": "PAN-6704: Pop-out diff: retries forever on a bad diff source and hides the 404; conversation id in OVERDECK_CONVERSATION isn't accepted by /api/conversations (#6744)",
              "authoredAt": "2026-12-18T21:37:41-05:00"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/lib/overdeck/__tests__/conversation-diffs.test.ts"
            }
          },
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/lib/overdeck/__tests__/work-start-state.test.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/lib/overdeck/__tests__/work-start-state.test.ts",
            "source": {
              "kind": "commit",
              "repo": "overdeck",
              "sha": "c863fe3423b0db7bed181c6701aa34f38eaf783e",
              "subject": "PAN-6748: name the failed stack rebuild and hold it while Docker's bridge pool is full (#6750)",
              "authoredAt": "2026-12-18T21:38:49-05:00"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/lib/overdeck/__tests__/work-start-state.test.ts"
            }
          },
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/lib/overdeck/conversation-diffs.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/lib/overdeck/conversation-diffs.ts",
            "source": {
              "kind": "commit",
              "repo": "overdeck",
              "sha": "5c726f401d9e4cba185f5c4bca6aba949b114df2",
              "subject": "PAN-6704: Pop-out diff: retries forever on a bad diff source and hides the 404; conversation id in OVERDECK_CONVERSATION isn't accepted by /api/conversations (#6744)",
              "authoredAt": "2026-12-18T21:37:41-05:00"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/lib/overdeck/conversation-diffs.ts"
            }
          },
          {
            "state": "made",
            "repo": "overdeck",
            "path": "src/lib/overdeck/work-start-state.ts",
            "absolutePath": "/home/you/Projects/overdeck/src/lib/overdeck/work-start-state.ts",
            "source": {
              "kind": "commit",
              "repo": "overdeck",
              "sha": "c863fe3423b0db7bed181c6701aa34f38eaf783e",
              "subject": "PAN-6748: name the failed stack rebuild and hold it while Docker's bridge pool is full (#6750)",
              "authoredAt": "2026-12-18T21:38:49-05:00"
            },
            "open": {
              "rootId": "project:overdeck",
              "path": "src/lib/overdeck/work-start-state.ts"
            }
          }
        ]
      }
    ],
    "unmapped": [
      {
        "state": "made",
        "repo": "overdeck",
        "path": "changelog.d/pan-6658.md",
        "absolutePath": "/home/you/Projects/overdeck/changelog.d/pan-6658.md",
        "source": {
          "kind": "pull-request",
          "issueId": "PAN-6658",
          "repo": "overdeck",
          "url": "https://github.com/eltmon/overdeck/pull/6746",
          "state": "merged"
        },
        "open": {
          "rootId": "project:overdeck",
          "path": "changelog.d/pan-6658.md"
        }
      },
      {
        "state": "made",
        "repo": "overdeck",
        "path": "docs.json",
        "absolutePath": "/home/you/Projects/overdeck/docs.json",
        "source": {
          "kind": "pull-request",
          "issueId": "PAN-6658",
          "repo": "overdeck",
          "url": "https://github.com/eltmon/overdeck/pull/6746",
          "state": "merged"
        },
        "open": {
          "rootId": "project:overdeck",
          "path": "docs.json"
        }
      },
      {
        "state": "in_progress",
        "repo": "overdeck",
        "path": "tests/unit/lib/overdeck/no-loss-matrix.ts",
        "absolutePath": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/tests/unit/lib/overdeck/no-loss-matrix.ts",
        "source": {
          "kind": "workspace",
          "issueId": "PAN-6711",
          "repo": "overdeck",
          "workspace": "/home/you/Projects/overdeck/workspaces/feature-pan-6711",
          "uncommitted": false
        },
        "open": {
          "rootId": "issue:PAN-6711",
          "path": "tests/unit/lib/overdeck/no-loss-matrix.ts"
        }
      },
      {
        "state": "proposed",
        "repo": "overdeck",
        "path": "changelog.d/pan-6711.md",
        "absolutePath": null,
        "source": {
          "kind": "plan-item",
          "issueId": "PAN-6711",
          "plan": "/home/you/Projects/overdeck/workspaces/feature-pan-6711/.pan/specs/2026-12-18-PAN-6711-architecture-map-view-impact-overlay-in-the-dashboard-with-click-through-to-plan-items-prs-and-files.xbrief.json",
          "itemId": "docs",
          "itemTitle": "Document the architecture map routes in features/architecture-maps.mdx, DASHBOARD-ARCHITECTURE.md, the changelog and the codebase map"
        },
        "open": null
      }
    ],
    "warnings": [
      "PAN-6725 has no plan"
    ]
  }
};
